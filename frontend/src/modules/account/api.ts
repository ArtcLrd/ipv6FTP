import client from '../../core/api/client';
import {
  EmailChallengeRequestSchema, EmailChallengeResponseSchema, EmailVerifyRequestSchema,
  FreshAuthRequestSchema, FreshAuthResponseSchema, PasswordChangeRequestSchema,
  RecoveryBeginRequestSchema, RecoveryBeginResponseSchema, RecoveryCodesResponseSchema,
  RecoveryCompleteRequestSchema, RecoveryCompleteResponseSchema,
  RecoveryProveRequestSchema, RecoveryProveResponseSchema, RecoveryCodesRequestSchema, FRESH_AUTH_OPERATIONS,
  RecoveryAckRequestSchema, DeletionCredentialsSchema, DeletionStatusResponseSchema, ProfileResponseSchema, SessionsResponseSchema, UsernameChangeRequestSchema,
} from '../../core/api/contractsV2';
import type { z } from 'zod';

/**
 * Account-security API (M3). Requests are validated against the strict v2
 * contracts before leaving the device and responses before they are used.
 */
const V2 = '/api/v2';

/** A successful HTTP response whose body cannot be trusted against its contract. */
export class InvalidApiResponseError extends Error {
  constructor(cause: unknown) {
    super('The server returned an invalid response.');
    this.name = 'InvalidApiResponseError';
    this.cause = cause;
  }
}

function newOperationId(): string {
  // Not security sensitive; the server binds it to the actor and payload fingerprint.
  const bytes = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function post<S extends z.ZodTypeAny>(path: string, body: unknown, response: S, publicRequest = false): Promise<z.infer<S>> {
  const { data } = await client.post(`${V2}${path}`, body, publicRequest ? { public: true } : undefined);
  try {
    return response.parse(data);
  } catch (cause) {
    throw new InvalidApiResponseError(cause);
  }
}

// ---- recovery (unauthenticated; responses are intentionally generic) ----

export async function beginRecovery(input: z.input<typeof RecoveryBeginRequestSchema>): Promise<string> {
  const body = RecoveryBeginRequestSchema.parse(input);
  return (await post('/recovery/begin', body, RecoveryBeginResponseSchema, true)).recovery_id;
}

export async function proveRecovery(input: z.input<typeof RecoveryProveRequestSchema>): Promise<string> {
  const body = RecoveryProveRequestSchema.parse(input);
  return (await post('/recovery/prove', body, RecoveryProveResponseSchema, true)).recovery_grant;
}

/** Returns the replacement saved-code set. It does not sign the user in. */
export async function completeRecovery(input: z.input<typeof RecoveryCompleteRequestSchema>): Promise<string[]> {
  const body = RecoveryCompleteRequestSchema.parse(input);
  return (await post('/recovery/complete', body, RecoveryCompleteResponseSchema, true)).recovery_codes;
}

// ---- pending deletion (signed out; the password is the proof) ----

export async function getDeletionStatus(username: string, password: string) {
  const body = DeletionCredentialsSchema.parse({ username, password });
  return post('/account/deletion/status', body, DeletionStatusResponseSchema, true);
}

export async function cancelDeletion(username: string, password: string): Promise<void> {
  const body = DeletionCredentialsSchema.parse({ username, password });
  await client.post(`${V2}/account/deletion/cancel`, body, { public: true });
}

// ---- authenticated account security ----

export type FreshAuthOperation = (typeof FRESH_AUTH_OPERATIONS)[number];

/** Short-lived grant bound to one operation; never reuse it for another. */
export async function requestFreshAuth(password: string, operation: FreshAuthOperation): Promise<string> {
  const body = FreshAuthRequestSchema.parse({ password, operation });
  return (await post('/account/reauth', body, FreshAuthResponseSchema)).fresh_auth_grant;
}

export async function changePassword(freshAuthGrant: string, newPassword: string): Promise<void> {
  const body = PasswordChangeRequestSchema.parse({ fresh_auth_grant: freshAuthGrant, new_password: newPassword });
  await client.post(`${V2}/account/password`, body, { headers: { 'Idempotency-Key': newOperationId() } });
}

/** Plaintext codes are returned once; callers must not log, persist or analytics-track them. */
export async function regenerateRecoveryCodes(freshAuthGrant: string): Promise<string[]> {
  const body = RecoveryCodesRequestSchema.parse({ fresh_auth_grant: freshAuthGrant });
  const { data } = await client.post(`${V2}/account/recovery-codes`, body, { headers: { 'Idempotency-Key': newOperationId() } });
  return RecoveryCodesResponseSchema.parse(data).recovery_codes;
}

export async function acknowledgeRecoveryCodes(code: string): Promise<void> {
  await client.post(`${V2}/auth/setup/ack-recovery-codes`, RecoveryAckRequestSchema.parse({ code }), { headers: { 'Idempotency-Key': newOperationId() } });
}

export async function startEmailVerification(freshAuthGrant: string, email: string): Promise<string> {
  const body = EmailChallengeRequestSchema.parse({ fresh_auth_grant: freshAuthGrant, email });
  return (await post('/account/email/challenge', body, EmailChallengeResponseSchema)).challenge_id;
}

export async function verifyEmail(challengeId: string, code: string): Promise<void> {
  const body = EmailVerifyRequestSchema.parse({ challenge_id: challengeId, code });
  await client.post(`${V2}/account/email/verify`, body, { headers: { 'Idempotency-Key': newOperationId() } });
}

// ---- profile and sessions ----

async function read<S extends z.ZodTypeAny>(path: string, response: S): Promise<z.infer<S>> {
  const { data } = await client.get(`${V2}${path}`);
  try {
    return response.parse(data);
  } catch (cause) {
    throw new InvalidApiResponseError(cause);
  }
}

export type AccountProfile = z.infer<typeof ProfileResponseSchema>;
export type AccountSession = z.infer<typeof SessionsResponseSchema>['sessions'][number];

export function getProfile(): Promise<AccountProfile> {
  return read('/account/profile', ProfileResponseSchema);
}

export async function listSessions(): Promise<AccountSession[]> {
  return (await read('/account/sessions', SessionsResponseSchema)).sessions;
}

/** Never resend on an unknown outcome; reconcile the profile instead. */
export async function changeUsername(freshAuthGrant: string, username: string): Promise<void> {
  const body = UsernameChangeRequestSchema.parse({ fresh_auth_grant: freshAuthGrant, username });
  await client.post(`${V2}/account/username`, body);
}
