import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import client from '../client';
import * as auth from '../../../modules/auth/api';
import * as storage from '../../storage/secure';
import { useAuthStore } from '../../../modules/auth/store';

/** Setup-session restore through the real client, request gate and refresh interceptor. */
jest.mock('../../../config/env', () => ({ API_BASE_URL: 'https://example.test', APP_CONFIG: { TIMEOUT: 10000, RETRY_COUNT: 0 } }));
jest.mock('../../storage/secure', () => ({ readRetainedProfile: jest.fn().mockResolvedValue(null), writeRetainedProfile: jest.fn(), readProfileRemoval: jest.fn().mockResolvedValue(null), writeProfileRemoval: jest.fn(), getTokens: jest.fn(), clearTokens: jest.fn(), storeTokens: jest.fn(), markRefreshUncertain: jest.fn(), getOrCreateInstallationID: jest.fn(), CredentialStorageError: jest.requireActual('../../storage/secure').CredentialStorageError }));
jest.mock('../../../../modules/voice-engine', () => ({ __esModule: true, default: { identityFingerprint: jest.fn().mockResolvedValue('a'.repeat(64)) } }));
jest.mock('../../../modules/call/nativeVoice', () => ({ nativeVoiceCoordinator: { stopForSessionEnd: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../../services/signalingService', () => ({ terminateSignaling: jest.fn() }));
jest.mock('../../../app/providers', () => ({ queryClient: { cancelQueries: jest.fn(), clear: jest.fn() } }));
jest.mock('@sentry/react-native', () => ({ captureMessage: jest.fn() }));

const id = '11111111-1111-4111-8111-111111111111';
const session = { version: 2 as const, principalId: id, deviceId: id, sessionId: id, generation: 2 };
const snapshot = { schema_version: 2, revision: 2, principal_id: id, device_id: id, session_id: id, generation: 2,
  username: 'alice', account_type: 'registered', account_state: 'recovery_setup', capabilities: [], policy_version: 1,
  device_key_fingerprint: 'a'.repeat(64) };

it('restores a setup session whose access token expired while the app was away', async () => {
  let tokens = { accessToken: 'old', refreshToken: 'old-refresh-token-123', session };
  (storage.getTokens as jest.Mock).mockImplementation(async () => tokens);
  (storage.storeTokens as jest.Mock).mockImplementation(async (accessToken: string, refreshToken: string) => { tokens = { ...tokens, accessToken, refreshToken }; });
  const refresh = jest.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'new', refresh_token: 'new-refresh-token-123', expires_in_seconds: 900 } });
  const seen: string[] = [];
  client.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    seen.push(String(config.headers.Authorization));
    if (config.headers.Authorization === 'Bearer old') {
      throw new AxiosError('expired', 'ERR_BAD_REQUEST', config, undefined, { status: 401, statusText: 'Unauthorized', headers: {}, config, data: { code: 'ACCESS_EXPIRED' } });
    }
    return { data: snapshot, status: 200, statusText: 'OK', headers: {}, config };
  };

  await auth.restoreSession();

  expect(seen).toEqual(['Bearer old', 'Bearer new']);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(useAuthStore.getState().sessionStatus).toBe('setup');
  expect(storage.clearTokens).not.toHaveBeenCalled();

  // Foreground reconciliation must leave an in-progress setup alone.
  await auth.reconcileSession();
  expect(seen).toHaveLength(2);
  expect(useAuthStore.getState().sessionStatus).toBe('setup');
});
