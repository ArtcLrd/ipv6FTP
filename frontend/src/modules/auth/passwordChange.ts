import { getTokens, storeTokens, clearTokens, markRefreshUncertain, CredentialStorageError } from '../../core/storage/secure';
import { useAuthStore, type SessionStatus } from './store';
import { nativeVoiceCoordinator } from '../call/nativeVoice';
import axios from 'axios';
import { API_BASE_URL } from '../../config/env';
import { advanceIdentityGeneration, assertIdentityGeneration } from './generation';
import { useCallStore } from '../call/store';
import { clearPrivateAccountState, boundedLocalStop } from './sessionShared';

export async function beginPasswordChange() {
  if (useAuthStore.getState().sessionStatus !== 'authenticated') throw new Error('Sign in required');
  const callID = useCallStore.getState().callSessionID;
  const generation = advanceIdentityGeneration();
  useAuthStore.getState().setSessionStatus('password_changing');
  try {
    await boundedLocalStop(nativeVoiceCoordinator.stopForSessionEnd());
  } catch (error) {
    assertIdentityGeneration(generation);
    useAuthStore.getState().setSessionStatus('logout_failed');
    throw error;
  }
  try {
    const tokens = await getTokens();
    assertIdentityGeneration(generation);
    if (!tokens?.accessToken || !tokens.refreshToken) throw new CredentialStorageError('partial');
    await markRefreshUncertain(generation);
    if (callID) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(); }, 2000);
      });
      try {
        await Promise.race([
          axios.post(`${API_BASE_URL}/api/v1/calls/${encodeURIComponent(callID)}/end`, { reason: 'session_ended' }, {
            headers: { Authorization: `Bearer ${tokens.accessToken}` }, timeout: 2000, signal: controller.signal,
          }).then(() => undefined, () => undefined),
          deadline,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        controller.abort();
      }
      assertIdentityGeneration(generation);
    }
    return { generation, tokens };
  } catch (error) {
    assertIdentityGeneration(generation);
    useAuthStore.getState().setSessionStatus(error instanceof CredentialStorageError && error.kind !== 'unavailable'
      ? 'recovery_required' : 'storage_unavailable');
    throw error;
  }
}

export async function rejectPasswordChange(context: Awaited<ReturnType<typeof beginPasswordChange>>): Promise<void> {
  const { generation, tokens } = context;
  try {
    await storeTokens(tokens.accessToken, tokens.refreshToken, generation, tokens.session);
    assertIdentityGeneration(generation);
    useAuthStore.getState().setSessionStatus('authenticated');
  } catch (error) {
    assertIdentityGeneration(generation);
    useAuthStore.getState().setSessionStatus('storage_unavailable');
    throw error;
  }
}

export async function finishPasswordChange(
  generation: number,
  confirmed: boolean,
  statuses: { confirmed: SessionStatus; uncertain: SessionStatus } = { confirmed: 'password_changed', uncertain: 'password_change_uncertain' },
): Promise<void> {
  assertIdentityGeneration(generation);
  clearPrivateAccountState();
  try { await clearTokens(generation); }
  catch (error) {
    assertIdentityGeneration(generation);
    useAuthStore.getState().setSessionStatus('storage_unavailable');
    throw error;
  }
  assertIdentityGeneration(generation);
  useAuthStore.getState().setSessionStatus(confirmed ? statuses.confirmed : statuses.uncertain);
}
