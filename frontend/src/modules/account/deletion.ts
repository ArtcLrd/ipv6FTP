import { DeletionRequestSchema, DeletionStatusResponseSchema } from '../../core/api/contractsV2';
import { assertIdentityGeneration, currentIdentityGeneration } from '../auth/generation';
import { useAuthStore } from '../auth/store';
import { requestFreshAuth } from './api';
import { runSignOutMutation } from './signOutMutation';

/** Starts the 7-day deletion window. The server revokes every session, so the app signs out. */
export async function requestAccountDeletion(password: string): Promise<void> {
  const originalGeneration = currentIdentityGeneration();
  const grant = await requestFreshAuth(password, 'delete_account');
  assertIdentityGeneration(originalGeneration);
  await runSignOutMutation<string>({
    path: '/api/v2/account/deletion',
    body: DeletionRequestSchema.parse({ fresh_auth_grant: grant, confirm: true }),
    confirm: (response) => {
      const parsed = DeletionStatusResponseSchema.safeParse(response.data);
      if (response.status !== 200 || !parsed.success || parsed.data.state !== 'pending_deletion') return undefined;
      return parsed.data.deadline ?? undefined;
    },
    onConfirmed: (deadline) => useAuthStore.getState().setStateDeadline(deadline),
    statuses: { confirmed: 'deletion_scheduled', uncertain: 'deletion_unconfirmed' },
  });
}
