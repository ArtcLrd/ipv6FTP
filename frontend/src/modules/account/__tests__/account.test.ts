import { AxiosError } from 'axios';
import { act, renderHook } from '@testing-library/react-native';
import client from '../../../core/api/client';
import * as api from '../api';
import { initialRecoveryState, recoveryErrorMessage, recoveryReducer, useRecoveryFlow } from '../recoveryFlow';

jest.mock('../../../core/api/client', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));

const post = client.post as jest.Mock;
const get = client.get as jest.Mock;
const codes = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ${String(i).padStart(2, '0')}`);
const goodPassword = 'correct horse battery staple';

function apiError(status: number, code: string, extra: object = {}) {
  const config = { headers: {} } as any;
  return new AxiosError(code, 'ERR_BAD_REQUEST', config, undefined,
    { status, statusText: '', headers: {}, config, data: { error: { code, message: 'x', ...extra } } });
}

beforeEach(() => { post.mockReset(); get.mockReset(); });

describe('account api', () => {
  it('validates requests before sending anything', async () => {
    await expect(api.completeRecovery({ recovery_grant: 'g', new_password: 'short' })).rejects.toThrow();
    await expect(api.beginRecovery({ method: 'email', identifier: 'not-an-email' })).rejects.toThrow();
    await expect(api.verifyEmail('nope', '12345678')).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects malformed server responses', async () => {
    post.mockResolvedValueOnce({ data: { recovery_codes: codes.slice(0, 9) } });
    await expect(api.completeRecovery({ recovery_grant: 'g', new_password: goodPassword })).rejects.toThrow();
    post.mockResolvedValueOnce({ data: { recovery_grant: 'g', extra: true } });
    await expect(api.proveRecovery({ recovery_id: 'x'.repeat(20), code: 'ABCD-EFGH' })).rejects.toThrow();
  });

  it('sends operation ids on account mutations but not on credential-issuing recovery calls', async () => {
    post.mockResolvedValue({ data: {} });
    await api.changePassword('grant', goodPassword);
    expect(post.mock.calls[0][2].headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);

    post.mockReset();
    post.mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } });
    await api.beginRecovery({ method: 'saved_code', identifier: 'alice' });
    expect(post.mock.calls[0][2]).toEqual({ public: true });
  });

  it('uses unique operation ids per call', async () => {
    post.mockResolvedValue({ data: {} });
    await api.acknowledgeRecoveryCodes('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA');
    await api.acknowledgeRecoveryCodes('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA');
    const ids = post.mock.calls.map((c) => c[2].headers['Idempotency-Key']);
    expect(new Set(ids).size).toBe(2);
  });

  it('keeps the grant bound to a named operation', async () => {
    post.mockResolvedValueOnce({ data: { fresh_auth_grant: 'g', expires_in_seconds: 300 } });
    await expect(api.requestFreshAuth('pw', 'password_change')).resolves.toBe('g');
    expect(post.mock.calls[0][1]).toEqual({ password: 'pw', operation: 'password_change' });
    await expect(api.requestFreshAuth('pw', 'launch' as any)).rejects.toThrow();
  });
});

describe('recovery reducer', () => {
  it('advances after begin regardless of whether the account exists', () => {
    const s = recoveryReducer(initialRecoveryState, { type: 'begun', recoveryId: 'opaque' });
    expect(s.step).toBe('prove');
  });

  it('drops the spent grant and recovery id once codes are issued', () => {
    let s = recoveryReducer(initialRecoveryState, { type: 'begun', recoveryId: 'opaque' });
    s = recoveryReducer(s, { type: 'proved', grant: 'grant' });
    expect(s.grant).toBe('grant');
    s = recoveryReducer(s, { type: 'completed', codes });
    expect(s).toMatchObject({ step: 'codes', grant: null, recoveryId: null });
    expect(s.codes).toHaveLength(10);
  });

  it('keeps the step on failure and clears secrets on restart', () => {
    let s = recoveryReducer(initialRecoveryState, { type: 'begun', recoveryId: 'opaque' });
    s = recoveryReducer(s, { type: 'failed', error: 'nope' });
    expect(s).toMatchObject({ step: 'prove', error: 'nope', pending: false });
    s = recoveryReducer(s, { type: 'restart' });
    expect(s).toEqual(initialRecoveryState);
  });

  it('switching method resets progress', () => {
    const s = recoveryReducer({ ...initialRecoveryState, step: 'prove', recoveryId: 'x' }, { type: 'method', method: 'email' });
    expect(s).toMatchObject({ step: 'identify', method: 'email', recoveryId: null });
  });
});

describe('recoveryErrorMessage', () => {
  it('never distinguishes unknown accounts from wrong proofs', () => {
    expect(recoveryErrorMessage(apiError(403, 'forbidden'))).toMatch(/did not work or has expired/);
    expect(recoveryErrorMessage(apiError(403, 'forbidden'))).not.toMatch(/account|user|exist/i);
  });
  it('shows retry-after, offline and fallback copy', () => {
    expect(recoveryErrorMessage(apiError(429, 'rate_limited', { retry_after_seconds: 30 }))).toMatch(/30 seconds/);
    expect(recoveryErrorMessage(new AxiosError('offline', 'ERR_NETWORK'))).toMatch(/Could not reach the server/);
    expect(recoveryErrorMessage(new Error('boom'))).toBe('Something went wrong. Try again.');
  });
});

describe('useRecoveryFlow', () => {
  it('runs the saved-code journey end to end', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant-1' } })
      .mockResolvedValueOnce({ data: { recovery_codes: codes } });
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    expect(result.current.state.step).toBe('prove');
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });
    expect(result.current.state.step).toBe('reset');
    await act(async () => { await result.current.complete(goodPassword); });
    expect(result.current.state.step).toBe('codes');
    expect(post.mock.calls[1][1]).toEqual({ recovery_id: 'x'.repeat(20), code: 'ABCD-EFGH-IJKL' });
    expect(post.mock.calls[2][1]).toEqual({ recovery_grant: 'grant-1', new_password: goodPassword });
  });

  it('restarts after an uncertain proof instead of replaying a possibly consumed code', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockRejectedValueOnce(new AxiosError('timeout', 'ECONNABORTED'));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });
    expect(result.current.state).toMatchObject({ step: 'identify', recoveryId: null, grant: null, error: expect.stringMatching(/another unused saved code/i) });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('does not replay an uncertain completion and directs sign-in reconciliation', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant' } })
      .mockRejectedValueOnce(new AxiosError('timeout', 'ECONNABORTED'));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });
    await act(async () => { await result.current.complete(goodPassword); });
    expect(result.current.state).toMatchObject({ step: 'identify', recoveryId: null, grant: null, error: expect.stringMatching(/signing in with your new password/i) });
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('treats unavailable proof responses as uncertain and clears recovery identifiers', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockRejectedValueOnce(apiError(503, 'unavailable'));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });
    expect(result.current.state).toMatchObject({
      step: 'identify', recoveryId: null, grant: null, uncertain: 'proof',
      error: expect.stringMatching(/another unused saved code/i),
    });
  });

  it('treats any server-side proof failure as uncertain even without a recognized envelope', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockRejectedValueOnce(apiError(500, 'internal_error'));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });
    expect(result.current.state).toMatchObject({ step: 'identify', recoveryId: null, grant: null, uncertain: 'proof' });
  });

  it('treats unavailable completion responses as uncertain and clears the grant', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant-once' } })
      .mockRejectedValueOnce(apiError(503, 'unavailable'));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });
    await act(async () => { await result.current.complete(goodPassword); });
    expect(result.current.state).toMatchObject({
      step: 'identify', recoveryId: null, grant: null, uncertain: 'completion',
      error: expect.stringMatching(/signing in with your new password/i),
    });
  });

  it('treats malformed successful proof and completion responses as uncertain', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant', extra: true } });
    const proof = renderHook(() => useRecoveryFlow());
    await act(async () => { await proof.result.current.begin('alice'); });
    await act(async () => { await proof.result.current.prove('ABCD-EFGH-IJKL'); });
    expect(proof.result.current.state).toMatchObject({ step: 'identify', recoveryId: null, grant: null, uncertain: 'proof' });
    proof.unmount();

    post.mockReset();
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant-once' } })
      .mockResolvedValueOnce({ data: { recovery_codes: codes.slice(0, 9) } });
    const completion = renderHook(() => useRecoveryFlow());
    await act(async () => { await completion.result.current.begin('alice'); });
    await act(async () => { await completion.result.current.prove('ABCD-EFGH-IJKL'); });
    await act(async () => { await completion.result.current.complete(goodPassword); });
    expect(completion.result.current.state).toMatchObject({ step: 'identify', recoveryId: null, grant: null, uncertain: 'completion' });
  });

  it('keeps pre-dispatch validation failures retryable without discarding the recovery context', async () => {
    post.mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } });
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('bad'); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.current.state).toMatchObject({ step: 'prove', recoveryId: 'x'.repeat(20), uncertain: null, pending: false });
  });

  it('ignores a begin response after restart and allows a new attempt', async () => {
    let resolve!: (value: unknown) => void;
    post.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    post.mockResolvedValueOnce({ data: { recovery_id: 'y'.repeat(20) } });
    const { result } = renderHook(() => useRecoveryFlow());
    let old!: Promise<void>;
    act(() => { old = result.current.begin('alice'); });
    act(() => { result.current.restart(); });
    expect(result.current.state.step).toBe('identify');
    await act(async () => { await result.current.begin('bob'); });
    resolve({ data: { recovery_id: 'x'.repeat(20) } });
    await act(async () => { await old; });
    expect(result.current.state).toMatchObject({ step: 'prove', recoveryId: 'y'.repeat(20) });
  });

  it('ignores an in-flight begin after unmount', async () => {
    let resolve!: (value: unknown) => void;
    post.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const { result, unmount } = renderHook(() => useRecoveryFlow());
    let request!: Promise<void>;
    act(() => { request = result.current.begin('alice'); });
    unmount();
    resolve({ data: { recovery_id: 'x'.repeat(20) } });
    await request;
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('ignores an in-flight begin after changing recovery method', async () => {
    let resolve!: (value: unknown) => void;
    post.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const { result } = renderHook(() => useRecoveryFlow());
    let old!: Promise<void>;
    act(() => { old = result.current.begin('alice'); });
    act(() => { result.current.setMethod('email'); });
    resolve({ data: { recovery_id: 'x'.repeat(20) } });
    await act(async () => { await old; });
    expect(result.current.state).toMatchObject({ step: 'identify', method: 'email', recoveryId: null });
  });

  it('stays on the proof step after a wrong code so the user can retry', async () => {
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockRejectedValueOnce(apiError(403, 'forbidden'));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('WRONG-CODE-1'); });
    expect(result.current.state.step).toBe('prove');
    expect(result.current.state.error).toMatch(/did not work/);
  });

  it('ignores a second submit while one is in flight', async () => {
    let release!: (v: unknown) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => {
      const first = result.current.begin('alice');
      void result.current.begin('alice');
      release({ data: { recovery_id: 'x'.repeat(20) } });
      await first;
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('suppresses duplicate proof submissions while the first proof is pending', async () => {
    let release!: (value: unknown) => void;
    post.mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } });
    post.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });

    let first!: Promise<void>;
    act(() => {
      first = result.current.prove('ABCD-EFGH-IJKL');
      void result.current.prove('ABCD-EFGH-IJKL');
    });
    expect(post).toHaveBeenCalledTimes(2);
    await act(async () => {
      release({ data: { recovery_grant: 'grant' } });
      await first;
    });
    expect(result.current.state.step).toBe('reset');
  });

  it('suppresses duplicate completion submissions while reset is pending', async () => {
    let release!: (value: unknown) => void;
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant' } })
      .mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });

    let first!: Promise<void>;
    act(() => {
      first = result.current.complete(goodPassword);
      void result.current.complete(goodPassword);
    });
    expect(post).toHaveBeenCalledTimes(3);
    await act(async () => {
      release({ data: { recovery_codes: codes } });
      await first;
    });
    expect(result.current.state.step).toBe('codes');
  });

  it('ignores a proof response after the user restarts recovery', async () => {
    let release!: (value: unknown) => void;
    post.mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } });
    post.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });

    let proof!: Promise<void>;
    act(() => { proof = result.current.prove('ABCD-EFGH-IJKL'); });
    act(() => { result.current.restart(); });
    release({ data: { recovery_grant: 'late-grant' } });
    await act(async () => { await proof; });
    expect(result.current.state).toEqual(initialRecoveryState);
    expect(result.current.state.grant).toBeNull();
  });

  it('ignores a completion response after recovery changes method', async () => {
    let release!: (value: unknown) => void;
    post
      .mockResolvedValueOnce({ data: { recovery_id: 'x'.repeat(20) } })
      .mockResolvedValueOnce({ data: { recovery_grant: 'grant' } })
      .mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const { result } = renderHook(() => useRecoveryFlow());
    await act(async () => { await result.current.begin('alice'); });
    await act(async () => { await result.current.prove('ABCD-EFGH-IJKL'); });

    let completion!: Promise<void>;
    act(() => { completion = result.current.complete(goodPassword); });
    act(() => { result.current.setMethod('email'); });
    release({ data: { recovery_codes: codes } });
    await act(async () => { await completion; });
    expect(result.current.state).toMatchObject({ step: 'identify', method: 'email', grant: null, codes: null });
  });
});

describe('profile and session api', () => {
  const id = '11111111-1111-4111-8111-111111111111';

  it('reads the profile and sessions through strict contracts', async () => {
    const profile = { username: 'Old.Name', revision: 3, account_state: 'active', recovery_acknowledged: true, next_username_change_at: null };
    get.mockResolvedValueOnce({ data: profile });
    await expect(api.getProfile()).resolves.toEqual(profile);
    expect(get).toHaveBeenLastCalledWith('/api/v2/account/profile');
    const session = { session_id: id, device_id: id, issued_at: '2026-11-01T12:00:00Z', expires_at: '2026-12-01T12:00:00Z', current: true, revoked_at: null };
    get.mockResolvedValueOnce({ data: { sessions: [session] } });
    await expect(api.listSessions()).resolves.toEqual([session]);
    get.mockResolvedValueOnce({ data: { ...profile, extra: true } });
    await expect(api.getProfile()).rejects.toThrow(api.InvalidApiResponseError);
    get.mockResolvedValueOnce({ data: { sessions: null } });
    await expect(api.listSessions()).rejects.toThrow(api.InvalidApiResponseError);
  });

  it('validates a username before sending it', async () => {
    await expect(api.changeUsername('g', 'Bad Name')).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ data: '' });
    await api.changeUsername('g', 'new_name');
    expect(post).toHaveBeenCalledWith('/api/v2/account/username', { fresh_auth_grant: 'g', username: 'new_name' });
  });
});
