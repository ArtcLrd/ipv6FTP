import { getTokens, clearTokens, readProfileRemoval, CredentialStorageError } from '../../core/storage/secure';
import { refreshCredentials } from '../../core/api/interceptors';
import { useAuthStore } from './store';
import { nativeVoiceCoordinator } from '../call/nativeVoice';
import axios from 'axios';
import { advanceIdentityGeneration, assertIdentityGeneration, currentIdentityGeneration } from './generation';
import { isUpgradeRequired, BootstrapBindingError, clearPrivateAccountState, boundedLocalStop } from './sessionShared';
import { bootstrapV2, cleanupInvalidBinding, getMe, moveAcceptedRevision } from './bootstrap';
import { logout } from './logout';

let lastAutomaticCheck: { generation: number; time: number } | undefined;

let reconciliation: { generation: number; promise: Promise<void> } | undefined;

export function reconcileSession(): Promise<void> {
  const status = useAuthStore.getState().sessionStatus;
  const generation = currentIdentityGeneration();
  if (reconciliation?.generation === generation) return reconciliation.promise;
  if (!['authenticated', 'offline', 'restricted', 'pending_deletion', 'quota_gated'].includes(status)) return Promise.resolve();
  if (lastAutomaticCheck?.generation === generation && Date.now() - lastAutomaticCheck.time < 2000) return Promise.resolve();
  lastAutomaticCheck = { generation, time: Date.now() };
  return runRestore(status === 'authenticated', generation);
}

export function restoreSession(): Promise<void> {
  return runRestore(false, currentIdentityGeneration());
}

export function reconcileEventSession(): Promise<void> {
  return runRestore(true, currentIdentityGeneration());
}

function runRestore(inForeground: boolean, generation: number): Promise<void> {
  if (reconciliation?.generation === generation) return reconciliation.promise;
  const promise = restoreStoredSession(inForeground, generation).finally(() => {
    if (reconciliation?.promise === promise) reconciliation = undefined;
  });
  reconciliation = { generation, promise };
  return promise;
}

async function restoreStoredSession(inForeground: boolean, generation: number): Promise<void> {
  if (useAuthStore.getState().sessionStatus === 'upgrade_required') return;
  if (!inForeground) useAuthStore.getState().setSessionStatus('restoring');
  try {
    const removal = await readProfileRemoval();
    assertIdentityGeneration(generation);
    if (removal) {
      await logout(removal);
      return;
    }
    const tokens = await getTokens();
    assertIdentityGeneration(generation);
    if (inForeground && tokens && !tokens.session) return;
    if (!tokens) { useAuthStore.getState().clearAuth(); return; }
    if (!tokens.accessToken) await refreshCredentials(generation);
    if (tokens.session) await bootstrapV2();
    else await getMe();
  } catch (error) {
    if (['upgrade_required', 'logout_failed', 'storage_unavailable', 'recovery_required'].includes(useAuthStore.getState().sessionStatus)) return;
    assertIdentityGeneration(generation);
    if (error instanceof BootstrapBindingError) {
      await cleanupInvalidBinding(generation);
    } else if (isUpgradeRequired(error)) {
      useAuthStore.getState().setSessionStatus('upgrade_required');
    } else if (error instanceof CredentialStorageError) {
      useAuthStore.getState().setSessionStatus(error.kind === 'unavailable' ? 'storage_unavailable' : 'recovery_required');
    } else if (axios.isAxiosError(error) && error.response?.status === 401) {
      try { await clearTokens(generation); } catch {
        assertIdentityGeneration(generation);
        useAuthStore.getState().setSessionStatus('storage_unavailable');
        return;
      }
      assertIdentityGeneration(generation);
      useAuthStore.getState().setSessionStatus('recovery_required');
    } else {
      useAuthStore.getState().setSessionStatus('offline');
    }
  } finally {
    if (inForeground && generation === currentIdentityGeneration() && useAuthStore.getState().sessionStatus !== 'authenticated') {
      const nextGeneration = advanceIdentityGeneration();
      moveAcceptedRevision(generation, nextGeneration);
      clearPrivateAccountState();
      await boundedLocalStop(nativeVoiceCoordinator.stopForSessionEnd()).catch(() => undefined);
    }
  }
}
