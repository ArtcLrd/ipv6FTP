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
import { assertIdentityGeneration, currentIdentityGeneration } from './generation';
import { readRetainedProfile, writeRetainedProfile } from '../../core/storage/secure';

export interface EnrollmentOptions {
  signal?: AbortSignal;
  onFinishDispatched?: () => void;
}

export class EnrollmentUncertainError extends Error {
  constructor() {
    super('Enrollment could not be confirmed. Sign in with your password to reconcile the session.');
    this.name = 'EnrollmentUncertainError';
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
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const signal = controller.signal;
  const config = { public: true, signal };
  let challengeId: string | undefined;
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
    challengeId = challenge.challenge_id;
    if (retained && challenge.principal_id !== retained.principalId) throw new Error('Remove the current profile from this device before signing in to another account.');
    if (challenge.server_key_id !== key.key_id) {
      key = await fetchKey();
      challenge = await fetchChallenge();
      challengeId = challenge.challenge_id;
      if (retained && challenge.principal_id !== retained.principalId) throw new Error('Remove the current profile from this device before signing in to another account.');
    }
    if (challenge.server_key_id !== key.key_id) throw new Error('Enrollment server key changed');
    if (!retained) {
      await writeRetainedProfile({ principalId: challenge.principal_id, scope: `principal:${challenge.principal_id}`, username: username.trim().toLowerCase() });
      checkCurrent();
    }

    const handshake = await VoiceEngine.beginEnrollmentProof({
      challengeId: challenge.challenge_id,
      principalId: challenge.principal_id,
      nonce: challenge.nonce,
      serverKey: key.public_key,
      keyId: key.key_id,
      origin: new URL(API_BASE_URL).origin,
      rotation: key.rotation,
      ttlSeconds: challenge.expires_in_seconds,
      legacyScope: mode === 'resume' ? username.trim().toLowerCase() : undefined,
    });
    checkCurrent();
    options.onFinishDispatched?.();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => {
        controller.abort();
        reject(new EnrollmentUncertainError());
      }, FINISH_DEADLINE_MS);
    });
    try {
      const finishResponse = await Promise.race([
        client.post(
          '/api/v2/auth/enroll/finish',
          EnrollFinishRequestSchema.parse({ challenge_id: challenge.challenge_id, handshake }),
          config,
        ),
        timeout,
      ]) as { data: unknown };
      checkCurrent();
      const finish = EnrollFinishResponseSchema.parse(finishResponse.data);
      const proofResult = await Promise.race([
        VoiceEngine.finishEnrollmentProof(challenge.challenge_id, finish.handshake),
        timeout,
      ]);
      checkCurrent();
      const grant = SessionGrantSchema.parse(JSON.parse(proofResult));
      if (grant.principal_id !== challenge.principal_id) throw new Error('Enrollment account changed');
      return grant;
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  } finally {
    options.signal?.removeEventListener('abort', abortFromCaller);
    if (challengeId) await VoiceEngine.cancelEnrollmentProof(challengeId).catch(() => undefined);
  }
}
