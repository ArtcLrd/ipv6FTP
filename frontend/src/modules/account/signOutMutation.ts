import axios from 'axios';
import { API_BASE_URL } from '../../config/env';
import { ErrorEnvelopeSchema } from '../../core/api/contractsV2';
import { assertIdentityGeneration, identitySignal } from '../auth/generation';
import { beginPasswordChange, finishPasswordChange, rejectPasswordChange } from '../auth/api';
import type { SessionStatus } from '../auth/store';

const DEADLINE_MS = 10000;

/**
 * Sends one account mutation that ends every session, after stopping local activity and marking
 * the stored credentials uncertain. It is never resent: a definite rejection restores the session
 * and throws; a confirmed or unknown outcome clears credentials and requires sign-in.
 * `confirm` returns the confirmed result, or undefined when the response cannot be trusted.
 */
export async function runSignOutMutation<T>(options: {
  path: string;
  body: unknown;
  confirm: (response: { status: number; data?: unknown }) => T | undefined;
  statuses?: { confirmed: SessionStatus; uncertain: SessionStatus };
  onConfirmed?: (result: T) => void;
}): Promise<void> {
  const context = await beginPasswordChange();
  // Password change uses the default sign-out statuses.
  const statuses = options.statuses ? [options.statuses] as const : [] as const;
  const controller = new AbortController();
  const signal = identitySignal();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Account change timed out')); }, DEADLINE_MS);
  });
  let result: T;
  try {
    assertIdentityGeneration(context.generation);
    if (signal.aborted) throw new Error('Account change cancelled');
    const response = await Promise.race([
      axios.post(`${API_BASE_URL}${options.path}`, options.body, {
        headers: { Authorization: `Bearer ${context.tokens.accessToken}` },
        timeout: DEADLINE_MS,
        signal: controller.signal,
      }),
      deadline,
    ]);
    const confirmed = options.confirm(response);
    if (confirmed === undefined) throw new Error('Account change was not confirmed');
    result = confirmed;
  } catch (error) {
    assertIdentityGeneration(context.generation);
    const envelope = axios.isAxiosError(error) ? ErrorEnvelopeSchema.safeParse(error.response?.data) : null;
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const code = envelope?.success ? envelope.data.error.code : undefined;
    const rejected = (status === 400 && code === 'validation_failed') ||
      (status === 403 && (code === 'forbidden' || code === 'restricted')) ||
      (status === 409 && code === 'conflict') || (status === 429 && code === 'rate_limited');
    if (rejected) {
      await rejectPasswordChange(context);
      throw error;
    }
    await finishPasswordChange(context.generation, false, ...statuses);
    return;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
  assertIdentityGeneration(context.generation);
  options.onConfirmed?.(result);
  await finishPasswordChange(context.generation, true, ...statuses);
}
