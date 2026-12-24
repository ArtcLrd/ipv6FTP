import { PasswordChangeRequestSchema, newPassword } from '../../core/api/contractsV2';
import { assertIdentityGeneration, currentIdentityGeneration } from '../auth/generation';
import { requestFreshAuth } from './api';
import { runSignOutMutation } from './signOutMutation';

/** A lost mutation response may mean the server changed the password. */
export async function changeAccountPassword(currentPassword: string, nextPassword: string): Promise<void> {
  newPassword.parse(nextPassword);
  const originalGeneration = currentIdentityGeneration();
  const grant = await requestFreshAuth(currentPassword, 'password_change');
  assertIdentityGeneration(originalGeneration);
  await runSignOutMutation({
    path: '/api/v2/account/password',
    body: PasswordChangeRequestSchema.parse({ fresh_auth_grant: grant, new_password: nextPassword }),
    confirm: (response) => (response.status === 204 ? true : undefined),
  });
}
