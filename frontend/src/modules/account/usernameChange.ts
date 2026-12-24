import axios from 'axios';
import { newUsername } from '../../core/api/contractsV2';
import { reconcileEventSession } from '../auth/api';
import { assertIdentityGeneration, currentIdentityGeneration } from '../auth/generation';
import { useAuthStore } from '../auth/store';
import { changeUsername, requestFreshAuth } from './api';
import { clearConfirmedRename, confirmedRenameFor, recordConfirmedRename } from './confirmedRename';

export { clearConfirmedRename, confirmedRenameFor };

// The server answered and did not apply the change.
const REJECTED = new Set([400, 401, 403, 409, 429]);

export const normalizeUsername = (value: string) => value.trim().toLowerCase();

/**
 * Renames the signed-in account. Throws when the change was definitely not applied.
 * The mutation is never resent: success and lost responses are both settled by
 * reading the verified bootstrap snapshot.
 */
export async function changeAccountUsername(password: string, username: string): Promise<'changed' | 'unconfirmed'> {
  const target = newUsername.parse(normalizeUsername(username));
  const principal = useAuthStore.getState().user?.id;
  const previous = useAuthStore.getState().user?.username;
  if (!principal) throw new Error('Sign in required');
  const generation = currentIdentityGeneration();
  const grant = await requestFreshAuth(password, 'username_change');
  assertIdentityGeneration(generation);
  let serverConfirmed = false;
  try {
    await changeUsername(grant, target);
    serverConfirmed = true;
  } catch (error) {
    // Anything else is unknown, including an abort caused by the rename event
    // reconciling before the response arrived.
    if (axios.isAxiosError(error) && REJECTED.has(error.response?.status ?? 0)) throw error;
  }
  const applied = () => {
    const user = useAuthStore.getState().user;
    return user?.id === principal && user.username === target;
  };
  // A restore already in flight may predate the commit, so allow one more read.
  for (let attempt = 0; attempt < 2 && !applied() && useAuthStore.getState().sessionStatus === 'authenticated'; attempt++) {
    await reconcileEventSession().catch(() => undefined);
  }
  if (serverConfirmed || applied()) {
    // Only record for the same principal; never replay the write to confirm it.
    // A logout or identity change during the call clears the outcome and must not be repopulated for the old principal.
    const now = useAuthStore.getState().user;
    if (now ? now.id === principal : serverConfirmed && currentIdentityGeneration() === generation) recordConfirmedRename(principal, target, previous);
    return 'changed';
  }
  return 'unconfirmed';
}
