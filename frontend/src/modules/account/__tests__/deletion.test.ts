import axios, { AxiosError } from 'axios';
import { requestAccountDeletion } from '../deletion';
import { requestFreshAuth } from '../api';
import { beginPasswordChange, finishPasswordChange, rejectPasswordChange } from '../../auth/api';
import { currentIdentityGeneration } from '../../auth/generation';
import { useAuthStore } from '../../auth/store';

jest.mock('../../../config/env', () => ({ API_BASE_URL: 'https://example.test' }));
jest.mock('../api', () => ({ requestFreshAuth: jest.fn() }));
jest.mock('../../auth/api', () => ({ beginPasswordChange: jest.fn(), finishPasswordChange: jest.fn(), rejectPasswordChange: jest.fn() }));

const begin = beginPasswordChange as jest.Mock;
const finish = finishPasswordChange as jest.Mock;
const reject = rejectPasswordChange as jest.Mock;
const statuses = { confirmed: 'deletion_scheduled', uncertain: 'deletion_unconfirmed' };
const deadline = '2027-01-01T12:00:00Z';

beforeEach(() => {
  jest.clearAllMocks();
  useAuthStore.getState().clearAuth();
  (requestFreshAuth as jest.Mock).mockResolvedValue('grant');
  begin.mockResolvedValue({ generation: currentIdentityGeneration(), tokens: { accessToken: 'access', refreshToken: 'refresh' } });
  finish.mockResolvedValue(undefined);
  reject.mockResolvedValue(undefined);
});
afterEach(() => jest.restoreAllMocks());

it('signs out with the server deadline after fresh authentication', async () => {
  const post = jest.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { state: 'pending_deletion', deadline } });
  await requestAccountDeletion('password');
  expect(requestFreshAuth).toHaveBeenCalledWith('password', 'delete_account');
  expect(begin.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
  expect(post).toHaveBeenCalledWith('https://example.test/api/v2/account/deletion',
    { fresh_auth_grant: 'grant', confirm: true }, expect.objectContaining({ headers: { Authorization: 'Bearer access' } }));
  expect(useAuthStore.getState().stateDeadline).toBe(deadline);
  expect(finish).toHaveBeenCalledWith(currentIdentityGeneration(), true, statuses);
});

it.each([[403, 'forbidden'], [409, 'conflict']])('restores the session when the server rejects the request with %s', async (status, code) => {
  const response = { status, statusText: '', headers: {}, config: {} as any, data: { error: { code, message: 'no' } } };
  jest.spyOn(axios, 'post').mockRejectedValue(new AxiosError('rejected', 'ERR_BAD_REQUEST', undefined, undefined, response));
  await expect(requestAccountDeletion('password')).rejects.toThrow('rejected');
  expect(reject).toHaveBeenCalledTimes(1);
  expect(finish).not.toHaveBeenCalled();
});

it.each([
  ['the response is lost', () => Promise.reject(new AxiosError('offline', 'ERR_NETWORK'))],
  ['the response cannot be trusted', () => Promise.resolve({ status: 200, data: { state: 'active', deadline: null } })],
])('never resends and requires sign-in when %s', async (_label, respond) => {
  const post = jest.spyOn(axios, 'post').mockImplementation(respond);
  await requestAccountDeletion('password');
  expect(post).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledWith(currentIdentityGeneration(), false, statuses);
  expect(useAuthStore.getState().stateDeadline).toBeNull();
});

it('does not stop the session when the password is refused', async () => {
  (requestFreshAuth as jest.Mock).mockRejectedValue(new Error('refused'));
  await expect(requestAccountDeletion('password')).rejects.toThrow('refused');
  expect(begin).not.toHaveBeenCalled();
});
