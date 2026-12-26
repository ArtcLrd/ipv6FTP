import client from '../../core/api/client';
import { getTokens, clearTokens, readRetainedProfile, writeRetainedProfile, CredentialStorageError } from '../../core/storage/secure';
import { useAuthStore } from './store';
import { UserSchema } from '../../core/api/schemas';
import type { User } from '../../core/api/schemas';
import { nativeVoiceCoordinator } from '../call/nativeVoice';
import axios from 'axios';
import { advanceIdentityGeneration, assertIdentityGeneration, currentIdentityGeneration } from './generation';
import VoiceEngine from '../../../modules/voice-engine';
import { BootstrapSnapshotSchema } from '../../core/api/contractsV2';
import { acceptAccountEventCursor } from '../../realtime/accountEvents';
import { UnsupportedBootstrapError, isUpgradeRequired, BootstrapBindingError, clearPrivateAccountState, boundedLocalStop } from './sessionShared';

class StaleBootstrapError extends Error {}
let acceptedRevision: { session: string; generation: number; revision: number } | undefined;

/** Keeps the accepted bootstrap revision when a restore moves the same session to a new identity generation. */
export function moveAcceptedRevision(from: number, to: number): void {
  if (acceptedRevision?.generation === from) acceptedRevision.generation = to;
}

export async function bootstrapV2(): Promise<void> {
  const generation = currentIdentityGeneration();
  const tokens = await getTokens();
  assertIdentityGeneration(generation);
  if (!tokens?.session) throw new CredentialStorageError('partial');
  let fingerprint: string | null;
  try { fingerprint = await VoiceEngine.identityFingerprint(`principal:${tokens.session.principalId}`); }
  catch { throw new CredentialStorageError('unavailable'); }
  assertIdentityGeneration(generation);
  if (!fingerprint) throw new CredentialStorageError('recovery_required');
  const { data } = await client.get('/api/v2/auth/bootstrap', {
    params: { include: 'device_key_fingerprint', snapshot: 'extended' },
  });
  assertIdentityGeneration(generation);
  if (data && (data.schema_version !== 2 || !['registered', 'guest'].includes(data.account_type) || !['setup_pending', 'recovery_setup', 'active', 'restricted', 'pending_deletion'].includes(data.account_state))) {
    throw new UnsupportedBootstrapError();
  }
  const snapshot = BootstrapSnapshotSchema.parse(data);
  const session = tokens.session;
  if (snapshot.principal_id !== session.principalId || snapshot.device_id !== session.deviceId ||
      snapshot.session_id !== session.sessionId || snapshot.generation !== session.generation ||
      snapshot.account_type !== 'registered' || snapshot.device_key_fingerprint !== fingerprint) throw new BootstrapBindingError();
  const retained = await readRetainedProfile();
  assertIdentityGeneration(generation);
  if (retained && retained.principalId !== snapshot.principal_id) throw new BootstrapBindingError();
  if (acceptedRevision?.session === session.sessionId && acceptedRevision.generation === generation && snapshot.revision < acceptedRevision.revision) {
    throw new StaleBootstrapError();
  } else {
    acceptedRevision = { session: session.sessionId, generation, revision: snapshot.revision };
  }
  await writeRetainedProfile({ principalId: snapshot.principal_id, scope: `principal:${snapshot.principal_id}`, username: snapshot.username });
  assertIdentityGeneration(generation);
  if (snapshot.account_state === 'restricted' || snapshot.account_state === 'pending_deletion' || snapshot.eligibility?.all_services_gated) {
    useAuthStore.getState().setStateDeadline(snapshot.deletion_deadline ?? snapshot.reset_at ?? null);
    useAuthStore.getState().setSessionStatus(snapshot.account_state === 'restricted' ? 'restricted' : snapshot.account_state === 'pending_deletion' ? 'pending_deletion' : 'quota_gated');
    return;
  }
  if (snapshot.account_state === 'recovery_setup' || snapshot.account_state === 'setup_pending') {
    useAuthStore.getState().setSessionStatus('setup');
    return;
  }
  if (snapshot.account_state !== 'active') throw new CredentialStorageError('recovery_required');
  const previous = useAuthStore.getState().user;
  if (previous?.id === snapshot.principal_id && previous.username !== snapshot.username) {
    const nextGeneration = advanceIdentityGeneration();
    if (acceptedRevision) acceptedRevision.generation = nextGeneration;
    clearPrivateAccountState();
  }
  acceptAccountEventCursor(snapshot.event_cursor, currentIdentityGeneration());
  useAuthStore.getState().setUser({ id: snapshot.principal_id, username: snapshot.username,
    account_type: 'registered', identity_scope: `principal:${snapshot.principal_id}` });
}

export async function activateSetup(): Promise<void> {
  const generation = currentIdentityGeneration();
  try {
    const tokens = await getTokens();
    assertIdentityGeneration(generation);
    const key = tokens?.session?.sessionId;
    await client.post('/api/v2/auth/setup/activate', {}, key ? { headers: { 'Idempotency-Key': key } } : undefined);
  } catch (error) {
    if (!axios.isAxiosError(error) || (error.response && error.response.status < 500)) throw error;
    // A lost response may follow a committed activation. Reconcile the durable
    // session before deciding whether the user needs to retry.
    assertIdentityGeneration(generation);
    try { await bootstrapV2(); } catch (bootstrapError) {
      assertIdentityGeneration(generation);
      if (bootstrapError instanceof BootstrapBindingError) await cleanupInvalidBinding(generation);
      else if (isUpgradeRequired(bootstrapError)) useAuthStore.getState().setSessionStatus('upgrade_required');
      else if (bootstrapError instanceof CredentialStorageError) useAuthStore.getState().setSessionStatus(bootstrapError.kind === 'unavailable' ? 'storage_unavailable' : 'recovery_required');
      else useAuthStore.getState().setSessionStatus('offline');
      throw bootstrapError;
    }
    if (useAuthStore.getState().sessionStatus === 'authenticated') return;
    throw error;
  }
  assertIdentityGeneration(generation);
  try { await bootstrapV2(); } catch (error) {
    assertIdentityGeneration(generation);
    if (error instanceof BootstrapBindingError) await cleanupInvalidBinding(generation);
    else if (isUpgradeRequired(error)) useAuthStore.getState().setSessionStatus('upgrade_required');
    else if (error instanceof CredentialStorageError) useAuthStore.getState().setSessionStatus(error.kind === 'unavailable' ? 'storage_unavailable' : 'recovery_required');
    else useAuthStore.getState().setSessionStatus('offline');
    throw error;
  }
}

export async function getMe(): Promise<User | null> {
  const generation = currentIdentityGeneration();
  try {
    const { data: rawData } = await client.get('/api/v1/auth/me');
    const data = UserSchema.parse(rawData);
    assertIdentityGeneration(generation);
    useAuthStore.getState().setUser(data);
    return data;
  } catch (error) { assertIdentityGeneration(generation); throw error; }
}

export async function cleanupInvalidBinding(generation: number): Promise<void> {
  assertIdentityGeneration(generation);
  const cleanupGeneration = advanceIdentityGeneration();
  acceptedRevision = undefined;
  useAuthStore.getState().setSessionStatus('recovery_required');
  clearPrivateAccountState();
  try { require('../../services/signalingService').terminateSignaling(); } catch { /* startup */ }
  try {
    await boundedLocalStop(nativeVoiceCoordinator.stopForSessionEnd());
    await clearTokens(cleanupGeneration);
  } catch {
    assertIdentityGeneration(cleanupGeneration);
    useAuthStore.getState().setSessionStatus('logout_failed');
  }
}
