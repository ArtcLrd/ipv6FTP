import axios from 'axios';
import VoiceEngine from '../../../../modules/voice-engine';
import client from '../../../core/api/client';
import { enrollRegisteredDevice, EnrollmentIdentityReplacedError, EnrollmentUncertainError } from '../enrollment';
import { advanceIdentityGeneration } from '../generation';
import { readRetainedProfile } from '../../../core/storage/secure';

jest.mock('../../../../modules/voice-engine', () => ({
  beginEnrollmentProof: jest.fn(),
  finishEnrollmentProof: jest.fn(),
  cancelEnrollmentProof: jest.fn().mockResolvedValue(undefined),
  replaceRevokedEnrollmentIdentity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../core/api/client', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../../config/env', () => ({ API_BASE_URL: 'https://example.test' }));
jest.mock('../../../core/storage/secure', () => ({ readRetainedProfile: jest.fn().mockResolvedValue(null), writeRetainedProfile: jest.fn().mockResolvedValue(undefined), CredentialStorageError: jest.requireActual('../../../core/storage/secure').CredentialStorageError }));

const principal = '11111111-2222-4333-8444-555555555555';
const challenge = '99999999-2222-4333-8444-555555555555';
const grant = {
  principal_id: principal, device_id: principal, session_id: principal,
  generation: 2, account_state: 'recovery_setup',
  access_token: 'access', refresh_token: 'abcdefghijklmnop', expires_in_seconds: 900,
};
const post = client.post as jest.Mock;
const begin = VoiceEngine.beginEnrollmentProof as jest.Mock;
const finish = VoiceEngine.finishEnrollmentProof as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  (readRetainedProfile as jest.Mock).mockResolvedValue(null);
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: {
      challenge_id: challenge, principal_id: principal, nonce: 'A'.repeat(43),
      server_key_id: 'k1', expires_in_seconds: 120,
    } };
    return { data: { handshake: 'A'.repeat(64) } };
  });
  (client.get as jest.Mock).mockResolvedValue({ data: { key_id: 'k1', public_key: 'A'.repeat(43) } });
  begin.mockResolvedValue('A'.repeat(128));
  finish.mockResolvedValue(JSON.stringify(grant));
});

it('rejects a different principal before native proof', async () => {
  (readRetainedProfile as jest.Mock).mockResolvedValue({ principalId: challenge, scope: `principal:${challenge}`, username: 'old' });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toThrow('Remove the current profile');
  expect(begin).not.toHaveBeenCalled();
});

it('allows the retained principal to enroll after a username change', async () => {
  (readRetainedProfile as jest.Mock).mockResolvedValue({ principalId: principal, scope: `principal:${principal}`, username: 'old' });
  await expect(enrollRegisteredDevice('resume', 'newname', 'password')).resolves.toEqual(grant);
  expect(begin).toHaveBeenCalledTimes(1);
});

it('requires profile removal before registration', async () => {
  (readRetainedProfile as jest.Mock).mockResolvedValue({ principalId: principal, scope: `principal:${principal}`, username: 'old' });
  await expect(enrollRegisteredDevice('register', 'newname', 'password')).rejects.toThrow('Remove the current profile');
  expect(post).not.toHaveBeenCalled();
});

it('reports the created account when the challenge is rate limited after begin', async () => {
  const onAccountCreated = jest.fn();
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/begin')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    throw { isAxiosError: true, response: { status: 429 } };
  });
  await expect(enrollRegisteredDevice('register', 'newname', 'a longer password', { onAccountCreated })).rejects.toMatchObject({ response: { status: 429 } });
  expect(onAccountCreated).toHaveBeenCalledTimes(1);
});

it('does not report a created account when begin is refused or on resume', async () => {
  const onAccountCreated = jest.fn();
  await expect(enrollRegisteredDevice('resume', 'alice', 'password', { onAccountCreated })).resolves.toEqual(grant);
  post.mockRejectedValue({ isAxiosError: true, response: { status: 409 } });
  await expect(enrollRegisteredDevice('register', 'newname', 'a longer password', { onAccountCreated })).rejects.toBeDefined();
  expect(onAccountCreated).not.toHaveBeenCalled();
});

it('returns the scoped grant after native proof and marks all proof requests public', async () => {
  await expect(enrollRegisteredDevice('resume', 'Alice', 'password')).resolves.toEqual(grant);
  expect(begin).toHaveBeenCalledWith(expect.objectContaining({ challengeId: challenge, principalId: principal, legacyScope: 'alice' }));
  expect(post).toHaveBeenCalledWith('/api/v2/auth/enroll/finish', {
    challenge_id: challenge, handshake: 'A'.repeat(128),
  }, expect.objectContaining({ public: true }));
  expect(finish).toHaveBeenCalledWith(challenge, 'A'.repeat(64));
  expect(VoiceEngine.cancelEnrollmentProof).not.toHaveBeenCalled();
});

function enrollmentError(status: number, code: string) {
  return new axios.AxiosError('request failed', undefined, undefined, undefined, {
    status, statusText: 'Conflict', headers: {}, config: {} as any,
    data: { error: { code } },
  });
}

it('replaces the revoked key once and retries with a fresh challenge under the same setup grant', async () => {
  let challenges = 0;
  const events: string[] = [];
  (VoiceEngine.replaceRevokedEnrollmentIdentity as jest.Mock).mockImplementationOnce(async () => { events.push('replace'); });
  post.mockImplementation(async (path: string, body: any) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) {
      challenges++;
      events.push(`challenge-${challenges}`);
      expect(body.setup_grant).toBe('setup');
      return { data: { challenge_id: challenges === 1 ? challenge : '88888888-2222-4333-8444-555555555555',
        principal_id: principal, nonce: (challenges === 1 ? 'A' : 'B').repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    }
    if (path.endsWith('/finish') && post.mock.calls.filter(([url]) => url.endsWith('/finish')).length === 1) {
      throw enrollmentError(409, 'device_key_revoked');
    }
    return { data: { handshake: 'A'.repeat(64) } };
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).resolves.toEqual(grant);
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).toHaveBeenCalledTimes(1);
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).toHaveBeenCalledWith(challenge, principal);
  expect(challenges).toBe(2);
  expect(events).toEqual(['challenge-1', 'challenge-2', 'replace']);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(begin.mock.calls[0][0].challengeId).toBe(challenge);
  expect(begin.mock.calls[1][0]).toEqual(expect.objectContaining({
    challengeId: '88888888-2222-4333-8444-555555555555', nonce: 'B'.repeat(43), principalId: principal,
  }));
  expect(post.mock.calls.filter(([url]) => url.endsWith('/finish'))).toHaveLength(2);
});

it('never performs a second key replacement or a third finish attempt', async () => {
  let finishRequests = 0;
  let challenges = 0;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenges++ === 0 ? challenge : '88888888-2222-4333-8444-555555555555',
      principal_id: principal, nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    finishRequests++;
    throw enrollmentError(409, 'device_key_revoked');
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toBeInstanceOf(axios.AxiosError);
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).toHaveBeenCalledTimes(1);
  expect(finishRequests).toBe(2);
  expect(challenges).toBe(2);
});

it('cancels the old native proof when a fresh challenge belongs to another principal', async () => {
  let challenges = 0;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) {
      const index = challenges++;
      return { data: { challenge_id: index === 0 ? challenge : '88888888-2222-4333-8444-555555555555',
        principal_id: index === 0 ? principal : 'aaaaaaaa-2222-4333-8444-555555555555',
        nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    }
    throw enrollmentError(409, 'device_key_revoked');
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toThrow('Enrollment account changed');
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledTimes(1);
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledWith(challenge);
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
});

it('does not rotate if the fresh-challenge request is unavailable', async () => {
  let challenges = 0;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) {
      challenges++;
      if (challenges === 2) throw new axios.AxiosError('Network Error');
      return { data: { challenge_id: challenge, principal_id: principal,
        nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    }
    throw enrollmentError(409, 'device_key_revoked');
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toBeDefined();
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
  expect(challenges).toBe(2);
});

it('does not replace identity or retry on a generic 409 conflict', async () => {
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    throw enrollmentError(409, 'conflict');
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toMatchObject({ response: { status: 409 } });
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
  expect(begin).toHaveBeenCalledTimes(1);
});

it.each([
  ['offline', () => new axios.AxiosError('Network Error')],
  ['server failure', () => enrollmentError(503, 'device_key_revoked')],
])('does not rotate after %s enrollment failure', async (_label, makeError) => {
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    throw makeError();
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toBeDefined();
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
  expect(begin).toHaveBeenCalledTimes(1);
});

it('does not rotate when cancellation or generation change wins before the definitive conflict is handled', async () => {
  const controller = new AbortController();
  let rejectFinish!: (error: unknown) => void;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    return new Promise((_resolve, reject) => { rejectFinish = reject; });
  });
  const pending = enrollRegisteredDevice('resume', 'alice', 'password', { signal: controller.signal });
  for (let i = 0; i < 20 && !rejectFinish; i++) await Promise.resolve();
  advanceIdentityGeneration();
  controller.abort();
  rejectFinish(enrollmentError(409, 'device_key_revoked'));
  await expect(pending).rejects.toBeDefined();
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
});

it('discards a proof superseded by an identity change before submitting it', async () => {
  begin.mockImplementationOnce(async () => {
    advanceIdentityGeneration();
    return 'A'.repeat(128);
  });
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toMatchObject({ name: 'StaleIdentityError' });
  expect(post.mock.calls.map(([path]) => path)).not.toContain('/api/v2/auth/enroll/finish');
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledWith(challenge);
});

it('rejects a grant belonging to a different principal', async () => {
  finish.mockResolvedValueOnce(JSON.stringify({ ...grant, principal_id: challenge }));
  await expect(enrollRegisteredDevice('resume', 'alice', 'password')).rejects.toThrow('Enrollment account changed');
});

it('does not rotate when the identity generation changes before handling a definitive conflict', async () => {
  let rejectFinish!: (error: unknown) => void;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    return new Promise((_resolve, reject) => { rejectFinish = reject; });
  });
  const pending = enrollRegisteredDevice('resume', 'alice', 'password');
  for (let i = 0; i < 20 && !rejectFinish; i++) await Promise.resolve();
  advanceIdentityGeneration();
  rejectFinish(enrollmentError(409, 'device_key_revoked'));
  await expect(pending).rejects.toBeDefined();
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
});

it('cancels during native proof before finish dispatch and cleans up in finally', async () => {
  const controller = new AbortController();
  let completeProof!: (value: string) => void;
  begin.mockImplementationOnce(() => new Promise((resolve) => { completeProof = resolve; }));
  const pending = enrollRegisteredDevice('resume', 'alice', 'password', { signal: controller.signal });
  for (let i = 0; i < 20 && !completeProof; i++) await Promise.resolve();
  expect(completeProof).toBeDefined();
  controller.abort();
  completeProof('A'.repeat(128));
  await expect(pending).rejects.toThrow(/cancelled/);
  expect(post.mock.calls.map(([path]) => path)).not.toContain('/api/v2/auth/enroll/finish');
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledWith(challenge);
});

it('bounds a stalled native proof finalization and ignores its late result', async () => {
  jest.useFakeTimers();
  let resolveProof!: (value: string) => void;
  let dispatched = false;
  finish.mockImplementationOnce(() => new Promise((resolve) => { resolveProof = resolve; }));
  const pending = enrollRegisteredDevice('resume', 'alice', 'password', { onFinishDispatched: () => { dispatched = true; } });
  for (let i = 0; i < 20 && !dispatched; i++) await Promise.resolve();
  expect(dispatched).toBe(true);
  const rejected = expect(pending).rejects.toBeInstanceOf(EnrollmentUncertainError);
  await jest.advanceTimersByTimeAsync(20_000);
  await rejected;
  resolveProof(JSON.stringify(grant));
  await Promise.resolve();
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledWith(challenge);
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
  jest.useRealTimers();
});

it('surfaces recovery guidance if cancellation arrives after native identity replacement commits', async () => {
  const controller = new AbortController();
  let replacementStarted!: () => void;
  let completeReplacement!: () => void;
  const started = new Promise<void>((resolve) => { replacementStarted = resolve; });
  const replacement = new Promise<void>((resolve) => { completeReplacement = resolve; });
  (VoiceEngine.replaceRevokedEnrollmentIdentity as jest.Mock).mockImplementationOnce(() => {
    replacementStarted();
    return replacement;
  });
  let finishes = 0;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    if (path.endsWith('/finish') && finishes++ === 0) throw enrollmentError(409, 'device_key_revoked');
    return { data: { handshake: 'A'.repeat(64) } };
  });
  const pending = enrollRegisteredDevice('resume', 'alice', 'password', { signal: controller.signal });
  await started;
  controller.abort();
  completeReplacement();
  await expect(pending).rejects.toBeInstanceOf(EnrollmentIdentityReplacedError);
  expect(post.mock.calls.filter(([path]) => path.endsWith('/finish'))).toHaveLength(1);
});

it('notifies native proof cancellation immediately when identity generation changes during replacement', async () => {
  let replacementStarted!: () => void;
  let completeReplacement!: () => void;
  const started = new Promise<void>((resolve) => { replacementStarted = resolve; });
  const replacement = new Promise<void>((resolve) => { completeReplacement = resolve; });
  (VoiceEngine.replaceRevokedEnrollmentIdentity as jest.Mock).mockImplementationOnce(() => {
    replacementStarted();
    return replacement;
  });
  let finishes = 0;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    if (path.endsWith('/finish') && finishes++ === 0) throw enrollmentError(409, 'device_key_revoked');
    return { data: { handshake: 'A'.repeat(64) } };
  });
  const pending = enrollRegisteredDevice('resume', 'alice', 'password');
  await started;
  advanceIdentityGeneration();
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledWith(challenge);
  completeReplacement();
  await expect(pending).rejects.toBeInstanceOf(EnrollmentIdentityReplacedError);
  expect(post.mock.calls.filter(([path]) => path.endsWith('/finish'))).toHaveLength(1);
});

it('does not rotate or retry when the finish response times out', async () => {
  jest.useFakeTimers();
  let dispatched = false;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) return { data: { setup_grant: 'setup', expires_in_seconds: 900 } };
    if (path.endsWith('/challenge')) return { data: { challenge_id: challenge, principal_id: principal,
      nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } };
    return new Promise(() => undefined);
  });
  const pending = enrollRegisteredDevice('resume', 'alice', 'password', { onFinishDispatched: () => { dispatched = true; } });
  for (let i = 0; i < 20 && !dispatched; i++) await Promise.resolve();
  const rejected = expect(pending).rejects.toBeInstanceOf(EnrollmentUncertainError);
  await jest.advanceTimersByTimeAsync(20_000);
  await rejected;
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
  expect(post.mock.calls.filter(([path]) => path.endsWith('/challenge'))).toHaveLength(1);
  jest.useRealTimers();
});

it('treats a finish deadline as uncertain, ignores a late response, and preserves proof cleanup', async () => {
  jest.useFakeTimers();
  let resolveFinish!: (value: unknown) => void;
  let dispatched = false;
  post.mockImplementation((path: string, ...args: any[]) => {
    if (path.endsWith('/finish')) return new Promise((resolve) => { resolveFinish = resolve; });
    return Promise.resolve({ data: path.endsWith('/resume') ? { setup_grant: 'setup', expires_in_seconds: 900 } : path.endsWith('/challenge') ? {
      challenge_id: challenge, principal_id: principal, nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120,
    } : { handshake: 'A'.repeat(64) } });
  });
  const pending = enrollRegisteredDevice('resume', 'alice', 'password', { onFinishDispatched: () => { dispatched = true; } });
  for (let i = 0; i < 20 && !dispatched; i++) await Promise.resolve();
  expect(dispatched).toBe(true);
  const rejected = expect(pending).rejects.toBeInstanceOf(EnrollmentUncertainError);
  await jest.advanceTimersByTimeAsync(20_000);
  await rejected;
  resolveFinish({ data: { handshake: 'A'.repeat(64) } });
  await Promise.resolve();
  expect(finish).not.toHaveBeenCalled();
  expect(VoiceEngine.finishEnrollmentProof).not.toHaveBeenCalled();
  expect(VoiceEngine.replaceRevokedEnrollmentIdentity).not.toHaveBeenCalled();
  expect(VoiceEngine.cancelEnrollmentProof).toHaveBeenCalledWith(challenge);
  jest.useRealTimers();
});

it('uses one finish deadline across a revoked-key replacement and clears it on success', async () => {
  jest.useFakeTimers();
  try {
    let resolveSecond!: (value: unknown) => void;
    let finishes = 0;
    let challenges = 0;
    post.mockImplementation((path: string) => {
      if (path.endsWith('/resume')) return Promise.resolve({ data: { setup_grant: 'setup', expires_in_seconds: 900 } });
      if (path.endsWith('/challenge')) return Promise.resolve({ data: { challenge_id: challenges++ === 0 ? challenge : '88888888-2222-4333-8444-555555555555',
        principal_id: principal, nonce: 'A'.repeat(43), server_key_id: 'k1', expires_in_seconds: 120 } });
      if (finishes++ === 0) return Promise.reject(enrollmentError(409, 'device_key_revoked'));
      return new Promise((resolve) => { resolveSecond = resolve; });
    });
    const pending = enrollRegisteredDevice('resume', 'alice', 'password');
    for (let i = 0; i < 50 && !resolveSecond; i++) await Promise.resolve();
    expect(resolveSecond).toBeDefined();
    expect(jest.getTimerCount()).toBe(1);
    resolveSecond({ data: { handshake: 'A'.repeat(64) } });
    await expect(pending).resolves.toEqual(grant);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(30_000);
  } finally { jest.useRealTimers(); }
});
