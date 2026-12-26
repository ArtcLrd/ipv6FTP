import client from '../../core/api/client';
import { storeTokens, clearTokens, CredentialStorageError } from '../../core/storage/secure';
import { useAuthStore } from './store';
import { advanceIdentityGeneration, assertIdentityGeneration, currentIdentityGeneration } from './generation';
import { enrollRegisteredDevice, EnrollmentUncertainError, type EnrollmentOptions } from './enrollment';
import { UsernameAvailabilityResponseSchema } from '../../core/api/contractsV2';
import { isUpgradeRequired, BootstrapBindingError, clearPrivateAccountState, requireSignedOut } from './sessionShared';
import { bootstrapV2, cleanupInvalidBinding } from './bootstrap';

const ENROLLMENT_UI_DEADLINE_MS = 20_000;

async function enroll(mode: 'register' | 'resume', username: string, password: string, options: EnrollmentOptions = {}): Promise<void> {
  requireSignedOut();
  useAuthStore.getState().setSessionStatus('enrolling');
  const generation = advanceIdentityGeneration();
  const attemptController = new AbortController();
  const abortAttempt = () => attemptController.abort();
  let finishDispatched = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline!: (error: EnrollmentUncertainError) => void;
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const enrollmentOptions: EnrollmentOptions = {
    signal: attemptController.signal,
    onAccountCreated: options.onAccountCreated,
    onFinishDispatched: () => {
      finishDispatched = true;
      options.onFinishDispatched?.();
      if (deadlineTimer) return; // one UI deadline per enrollment attempt
      deadlineTimer = setTimeout(() => {
        attemptController.abort();
        if (currentIdentityGeneration() === generation) {
          const recoveryGeneration = advanceIdentityGeneration();
          useAuthStore.getState().clearAuth();
          // Credential writes are serialized and generation-fenced. This tombstone
          // queues behind any in-flight write so it cannot resurrect the attempt.
          void clearTokens(recoveryGeneration).catch(() => {
            if (currentIdentityGeneration() === recoveryGeneration) {
              useAuthStore.getState().setSessionStatus('storage_unavailable');
            }
          });
        }
        rejectDeadline(new EnrollmentUncertainError());
      }, ENROLLMENT_UI_DEADLINE_MS);
    },
  };
  const cancelBeforeDispatch = () => {
    if (!finishDispatched && currentIdentityGeneration() === generation) {
      advanceIdentityGeneration();
      useAuthStore.getState().clearAuth();
    }
  };
  if (options.signal?.aborted) cancelBeforeDispatch();
  else options.signal?.addEventListener('abort', cancelBeforeDispatch, { once: true });
  if (options.signal?.aborted) abortAttempt();
  else options.signal?.addEventListener('abort', abortAttempt, { once: true });
  try {
    const transition = (async () => {
      let grant: Awaited<ReturnType<typeof enrollRegisteredDevice>>;
      try { grant = await enrollRegisteredDevice(mode, username, password, enrollmentOptions); }
      catch (error) { assertIdentityGeneration(generation); useAuthStore.getState().clearAuth(); throw error; }
      assertIdentityGeneration(generation);
      if (options.signal?.aborted) throw new Error('Enrollment cancelled or unconfirmed');
      try {
        await storeTokens(grant.access_token, grant.refresh_token, generation, {
          version: 2, principalId: grant.principal_id, deviceId: grant.device_id,
          sessionId: grant.session_id, generation: grant.generation,
        });
      } catch (error) { assertIdentityGeneration(generation); useAuthStore.getState().clearAuth(); throw error; }
      assertIdentityGeneration(generation);
      if (options.signal?.aborted) throw new Error('Enrollment cancelled or unconfirmed');
      clearPrivateAccountState();
      useAuthStore.getState().setSessionStatus('restoring');
      try { await bootstrapV2(); }
      catch (error) {
        assertIdentityGeneration(generation);
        if (error instanceof BootstrapBindingError) {
          await cleanupInvalidBinding(generation);
          throw error;
        }
        useAuthStore.getState().setSessionStatus(isUpgradeRequired(error) ? 'upgrade_required' : error instanceof CredentialStorageError
          ? error.kind === 'unavailable' ? 'storage_unavailable' : 'recovery_required'
          : 'offline');
        throw error;
      }
    })();
    await Promise.race([transition, deadline]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    options.signal?.removeEventListener('abort', cancelBeforeDispatch);
    options.signal?.removeEventListener('abort', abortAttempt);
  }
}

export async function login(username: string, password: string, options?: EnrollmentOptions): Promise<void> {
  return enroll('resume', username, password, options);
}

export async function checkUsernameAvailability(username: string, signal?: AbortSignal): Promise<{ available: boolean }> {
  const { data } = await client.get('/api/v2/usernames/availability', {
    public: true,
    params: { username: username.trim() },
    signal,
  });
  return UsernameAvailabilityResponseSchema.parse(data);
}

export async function register(username: string, password: string, options?: EnrollmentOptions): Promise<void> {
  return enroll('register', username, password, options);
}
