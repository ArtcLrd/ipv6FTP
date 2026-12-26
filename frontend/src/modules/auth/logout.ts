import { clearConfirmedRename } from '../account/confirmedRename';
import { getTokens, clearTokens, readProfileRemoval, writeProfileRemoval, readRetainedProfile, writeRetainedProfile } from '../../core/storage/secure';
import { useAuthStore } from './store';
import { nativeVoiceCoordinator } from '../call/nativeVoice';
import axios from 'axios';
import { API_BASE_URL } from '../../config/env';
import { advanceIdentityGeneration, assertIdentityGeneration, currentIdentityGeneration } from './generation';
import { useCallStore } from '../call/store';
import VoiceEngine from '../../../modules/voice-engine';
import { clearPrivateAccountState, requireSignedOut, boundedLocalStop } from './sessionShared';

let logoutFlight: Promise<void> | null = null;
let pendingProfileRemoval: { scope: string; username: string } | null = null;
let unconfirmedAccessToken: string | null = null;
let unconfirmedSessionVersion: 1 | 2 = 1;
let unconfirmedEverywhere = false;

export function canRetryServerLogout(): boolean { return unconfirmedAccessToken !== null; }

type RevokeOutcome = 'confirmed' | 'retryable' | 'unusable';
// An answered 401/403 means the bearer is expired or revoked; resending it cannot succeed.
const isUnusableBearer = (error: unknown) => axios.isAxiosError(error) && (error.response?.status === 401 || error.response?.status === 403);

async function revokeRemotely(token: string, version: 1 | 2, everywhere: boolean, callID?: string | null): Promise<RevokeOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const headers = { Authorization: `Bearer ${token}` };
  // The deadline also covers transports or mocks that ignore abort signals.
  const deadline = new Promise<RevokeOutcome>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve('retryable'); }, 5000); });
  const endCall = callID ? axios.post(`${API_BASE_URL}/api/v1/calls/${encodeURIComponent(callID)}/end`, { reason: 'session_ended' }, { timeout: 5000, signal: controller.signal, headers }).catch(() => undefined) : undefined;
  const path = everywhere ? '/api/v2/auth/logout-all' : `/api/v${version}/auth/logout`;
  const revoke = axios.post(`${API_BASE_URL}${path}`, {}, { timeout: 5000, signal: controller.signal, headers }).then((): RevokeOutcome => 'confirmed', (error): RevokeOutcome => isUnusableBearer(error) ? 'unusable' : 'retryable');
  try {
    const [confirmed] = await Promise.all([Promise.race([revoke, deadline]), Promise.race([endCall, deadline])]);
    return confirmed;
  } finally { if (timer) clearTimeout(timer); controller.abort(); }
}

let serverLogoutRetry: Promise<void> | null = null;

export function retryServerLogout(): Promise<void> {
  if (serverLogoutRetry) return serverLogoutRetry;
  const token = unconfirmedAccessToken;
  if (!token || useAuthStore.getState().sessionStatus !== 'logout_unconfirmed') return Promise.resolve();
  const generation = currentIdentityGeneration();
  serverLogoutRetry = revokeRemotely(token, unconfirmedSessionVersion, unconfirmedEverywhere).then((outcome) => {
    if (outcome === 'retryable' || token !== unconfirmedAccessToken || generation !== currentIdentityGeneration() ||
        useAuthStore.getState().sessionStatus !== 'logout_unconfirmed') return;
    // An unusable bearer is not proof of revocation: keep the warning but stop offering Retry.
    if (outcome === 'unusable') { unconfirmedAccessToken = null; unconfirmedEverywhere = false; }
    else dismissServerLogoutWarning();
  }).finally(() => { serverLogoutRetry = null; });
  return serverLogoutRetry;
}

export function dismissServerLogoutWarning(): void {
  unconfirmedAccessToken = null;
  unconfirmedEverywhere = false;
  useAuthStore.getState().clearAuth();
}

export async function retryLocalLogout(): Promise<void> {
  const removal = pendingProfileRemoval ?? await readProfileRemoval();
  await logout(removal ?? undefined);
}

export function removeLocalProfile(): Promise<void> {
  const user = useAuthStore.getState().user;
  if (!user) return Promise.reject(new Error('Sign in required'));
  return logout({ scope: user.identity_scope || user.username, username: user.username });
}

export async function removeSignedOutProfile(): Promise<void> {
  requireSignedOut();
  const generation = currentIdentityGeneration();
  const profile = await readRetainedProfile();
  assertIdentityGeneration(generation);
  requireSignedOut();
  if (profile) await logout({ scope: profile.scope, username: profile.username });
}

/** Ends every session for the account, then signs this phone out. Device keys are kept. */
export function logoutEverywhere(): Promise<void> {
  return logout(undefined, true);
}

export function logout(removal?: { scope: string; username: string }, everywhere = false): Promise<void> {
  if (logoutFlight) return logoutFlight;
  if (removal) pendingProfileRemoval = removal;
  const generation = advanceIdentityGeneration();
  clearConfirmedRename();
  useAuthStore.getState().setSessionStatus('terminating');
  const callID = useCallStore.getState().callSessionID;
  const localStop = nativeVoiceCoordinator.stopForSessionEnd();
  const previousTokens = getTokens();
  const stop = boundedLocalStop(localStop);
  const clearing = removal ? writeProfileRemoval(removal).then(async () => {
    await clearTokens(generation);
    await stop;
    assertIdentityGeneration(generation);
    await VoiceEngine.removeProfile(removal.scope, removal.username);
    await writeRetainedProfile(null);
    await writeProfileRemoval(null);
    pendingProfileRemoval = null;
  }) : clearTokens(generation);
  const localCleanup = Promise.allSettled([stop, clearing]);
  clearPrivateAccountState();
  logoutFlight = (async () => {
    let confirmed = false; // true only when the server confirmed revocation
    let unusable = false; // bearer rejected (401/403): revocation unconfirmed, but a retry cannot succeed
    let hadCredentials = true;
    try {
      const tokens = await previousTokens;
      if (tokens?.accessToken) { unconfirmedAccessToken = tokens.accessToken; unconfirmedSessionVersion = tokens.session ? 2 : 1; unconfirmedEverywhere = everywhere; }
      else if (!tokens && !unconfirmedAccessToken) hadCredentials = false;
      if (unconfirmedAccessToken) {
        const outcome = await revokeRemotely(unconfirmedAccessToken, unconfirmedSessionVersion, unconfirmedEverywhere, callID);
        confirmed = outcome === 'confirmed';
        unusable = outcome === 'unusable';
      }
      if (confirmed || unusable) { unconfirmedAccessToken = null; unconfirmedEverywhere = false; }
    } catch { /* Local clearing still proceeds when storage is unavailable. */ }
    const results = await localCleanup;
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    assertIdentityGeneration(generation);
    if (failed) { useAuthStore.getState().setSessionStatus('logout_failed'); throw failed.reason; }
    if (!confirmed && (hadCredentials || removal)) useAuthStore.getState().setSessionStatus('logout_unconfirmed');
    else { unconfirmedAccessToken = null; unconfirmedEverywhere = false; useAuthStore.getState().clearAuth(); }
  })();
  void logoutFlight.finally(() => { logoutFlight = null; }).catch(() => undefined);
  return logoutFlight;
}
