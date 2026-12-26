import VoiceEngine from '../../../modules/voice-engine';
import { API_BASE_URL } from '../../config/env';
import client from '../../core/api/client';
import {
  EnrollChallengeRequestSchema,
  EnrollChallengeResponseSchema,
  EnrollFinishRequestSchema,
  EnrollFinishResponseSchema,
  RegisteredBeginRequestSchema,
  ServerKeyResponseSchema,
  SessionGrantSchema,
  SetupGrantResponseSchema,
  SetupResumeRequestSchema,
} from '../../core/api/contractsV2';
import { assertIdentityGeneration, currentIdentityGeneration, identitySignal } from './generation';
import { readRetainedProfile, writeRetainedProfile } from '../../core/storage/secure';
import { normalizeError } from '../../core/api/appErrors';

export interface EnrollmentOptions {
  signal?: AbortSignal;
  onFinishDispatched?: () => void;
  /** Registration only: the server created the account, so any later failure is resumed by signing in. */
  onAccountCreated?: () => void;
}

export class EnrollmentUncertainError extends Error {
  constructor() {
    super('Enrollment could not be confirmed. Sign in with your password to reconcile the session.');
    this.name = 'EnrollmentUncertainError';
  }
}

export class EnrollmentIdentityReplacedError extends Error {
  constructor() {
    super('The revoked device identity was replaced, but enrollment was interrupted. Resume enrollment by signing in with your password.');
    this.name = 'EnrollmentIdentityReplacedError';
  }
}

const FINISH_DEADLINE_MS = 20_000;

/** Returns the authenticated grant to the session coordinator for durable storage. */
export async function enrollRegisteredDevice(
  mode: 'register' | 'resume',
  username: string,
  password: string,
  options: EnrollmentOptions = {},
) {
  if (!API_BASE_URL.startsWith('https://')) throw new Error('Device enrollment requires HTTPS');
  const generation = currentIdentityGeneration();
  const generationAbortSignal = identitySignal();
  const controller = new AbortController();
  const pendingProofIds = new Set<string>();
  const cancelNativePending = () => {
    for (const pendingId of pendingProofIds) {
      void VoiceEngine.cancelEnrollmentProof(pendingId).catch(() => undefined);
    }
  };
  const abortAttempt = () => {
    controller.abort();
    cancelNativePending();
  };
  const signal = controller.signal;
  const config = { public: true, signal };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let timeout: Promise<never> | undefined;
  if (options.signal?.aborted || generationAbortSignal.aborted) abortAttempt();
  else {
    options.signal?.addEventListener('abort', abortAttempt, { once: true });
    generationAbortSignal.addEventListener('abort', abortAttempt, { once: true });
  }
  const checkCurrent = () => {
    assertIdentityGeneration(generation);
    if (signal.aborted) throw new Error('Device enrollment cancelled or unconfirmed');
  };

  try {
    checkCurrent();
    const retained = await readRetainedProfile();
    checkCurrent();
    if (mode === 'register' && retained) throw new Error('Remove the current profile from this device before registering another account.');
    const body = mode === 'register'
      ? RegisteredBeginRequestSchema.parse({ username, password, schema_version: 2 })
      : SetupResumeRequestSchema.parse({ username, password });
    const path = mode === 'register' ? '/api/v2/auth/registered/begin' : '/api/v2/auth/setup/resume';
    const setup = SetupGrantResponseSchema.parse((await client.post(path, body, config)).data);
    if (mode === 'register') options.onAccountCreated?.();
    checkCurrent();
    const fetchKey = async () => {
      const { data } = await client.get('/api/v2/auth/server-key', { ...config, params: { rotation: 1 } });
      checkCurrent();
      return ServerKeyResponseSchema.parse(data);
    };
    const fetchChallenge = async () => {
      const { data } = await client.post('/api/v2/auth/enroll/challenge',
        EnrollChallengeRequestSchema.parse({ setup_grant: setup.setup_grant, rotation_supported: true }), config);
      checkCurrent();
      return EnrollChallengeResponseSchema.parse(data);
    };
    let key = await fetchKey();
    let challenge = await fetchChallenge();
    const assertChallengePrincipal = () => {
      if (retained && challenge.principal_id !== retained.principalId) {
        throw new Error('Remove the current profile from this device before signing in to another account.');
      }
    };
    assertChallengePrincipal();
    if (challenge.server_key_id !== key.key_id) {
      key = await fetchKey();
      challenge = await fetchChallenge();
      assertChallengePrincipal();
    }
    if (challenge.server_key_id !== key.key_id) throw new Error('Enrollment server key changed');
    if (!retained) {
      await writeRetainedProfile({ principalId: challenge.principal_id, scope: `principal:${challenge.principal_id}`, username: username.trim().toLowerCase() });
      checkCurrent();
    }

    let replacementAttempted = false;
    // One finish deadline per enrollment attempt; a replacement challenge reuses it.
    const armDeadline = (): Promise<never> => {
      if (!timeout) {
        timeout = new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => {
            abortAttempt();
            reject(new EnrollmentUncertainError());
          }, FINISH_DEADLINE_MS);
        });
        timeout.catch(() => undefined);
      }
      return timeout;
    };
    const completeChallenge = async (): Promise<ReturnType<typeof SessionGrantSchema.parse>> => {
      const attemptChallenge = challenge;
      pendingProofIds.add(attemptChallenge.challenge_id);
      const handshake = await VoiceEngine.beginEnrollmentProof({
        challengeId: attemptChallenge.challenge_id,
        principalId: attemptChallenge.principal_id,
        nonce: attemptChallenge.nonce,
        serverKey: key.public_key,
        keyId: key.key_id,
        origin: new URL(API_BASE_URL).origin,
        rotation: key.rotation,
        ttlSeconds: attemptChallenge.expires_in_seconds,
        legacyScope: mode === 'resume' ? username.trim().toLowerCase() : undefined,
      });
      checkCurrent();
      options.onFinishDispatched?.();
      const attemptTimeout = armDeadline();
      try {
        let finishResponse: { data: unknown };
        try {
          finishResponse = await Promise.race([
            client.post(
              '/api/v2/auth/enroll/finish',
              EnrollFinishRequestSchema.parse({ challenge_id: attemptChallenge.challenge_id, handshake }),
              config,
            ),
            attemptTimeout,
          ]) as { data: unknown };
        } catch (error) {
          if (error instanceof EnrollmentUncertainError) throw error;
          checkCurrent();
          if (replacementAttempted || normalizeError(error).code !== 'device_key_revoked') throw error;

          // A definitive server rejection consumed this challenge. Obtain fresh
          // same-principal authorization before replacing the local key.
          replacementAttempted = true;
          challenge = await fetchChallenge();
          assertChallengePrincipal();
          if (challenge.principal_id !== attemptChallenge.principal_id) throw new Error('Enrollment account changed');
          if (challenge.server_key_id !== key.key_id) {
            key = await fetchKey();
            if (challenge.server_key_id !== key.key_id) throw new Error('Enrollment server key changed');
          }
          checkCurrent();
          let identityReplaced = false;
          try {
            await VoiceEngine.replaceRevokedEnrollmentIdentity(attemptChallenge.challenge_id, attemptChallenge.principal_id);
            identityReplaced = true;
            pendingProofIds.delete(attemptChallenge.challenge_id);
            checkCurrent();
          } catch (error) {
            if (identityReplaced) throw new EnrollmentIdentityReplacedError();
            throw error;
          }
          return completeChallenge();
        }

        checkCurrent();
        const finish = EnrollFinishResponseSchema.parse(finishResponse.data);
        const proofResult = await Promise.race([
          VoiceEngine.finishEnrollmentProof(attemptChallenge.challenge_id, finish.handshake),
          attemptTimeout,
        ]);
        pendingProofIds.delete(attemptChallenge.challenge_id);
        checkCurrent();
        const grant = SessionGrantSchema.parse(JSON.parse(proofResult));
        if (grant.principal_id !== attemptChallenge.principal_id) throw new Error('Enrollment account changed');
        return grant;
      } finally {
        // The shared deadline is cleared once, by the attempt-level cleanup.
      }
    };
    return await completeChallenge();
  } finally {
    if (deadline) clearTimeout(deadline);
    options.signal?.removeEventListener('abort', abortAttempt);
    generationAbortSignal.removeEventListener('abort', abortAttempt);
    await Promise.all([...pendingProofIds].map((pendingId) =>
      VoiceEngine.cancelEnrollmentProof(pendingId).catch(() => undefined),
    ));
  }
}
