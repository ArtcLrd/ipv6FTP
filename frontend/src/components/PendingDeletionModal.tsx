import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, StyleSheet, Text, View } from 'react-native';
import axios from 'axios';
import { cancelDeletion, getDeletionStatus } from '../modules/account/api';
import { Theme } from '../theme';
import { GlassButton } from './GlassButton';

interface Props {
  username: string;
  password: string;
  /** The deletion is no longer pending; the caller signs in with the same credentials. */
  onCancelled: () => void;
  onClose: () => void;
}

const statusOf = (error: unknown) => (axios.isAxiosError(error) ? error.response?.status : undefined);

function failureText(error: unknown, fallback: string) {
  if (statusOf(error) === 429) return 'Too many attempts. Wait a minute, then try again.';
  if (statusOf(error) === 403) return 'The server refused this request. The cancellation window may have ended, or your password has changed. Close this and sign in again.';
  return fallback;
}

/** Shown after a sign-in that proved the password of an account awaiting deletion. */
export function PendingDeletionModal({ username, password, onCancelled, onClose }: Props) {
  const [deadline, setDeadline] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const flight = useRef(false);
  const live = useRef(true);
  // The first status read outlives its render; always resume through the latest handler.
  const cancelled = useRef(onCancelled);
  cancelled.current = onCancelled;
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  // Resolves true when the account is active again.
  const readStatus = useCallback(async () => {
    const status = await getDeletionStatus(username, password);
    if (!live.current) return false;
    if (status.state === 'active') { cancelled.current(); return true; }
    setDeadline(status.deadline);
    return false;
  }, [username, password]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    finally {
      flight.current = false;
      if (live.current) setBusy(false);
    }
  }, []);

  const load = () => run(async () => {
    try { await readStatus(); }
    catch (cause) { if (live.current) setError(failureText(cause, 'Could not read the deletion date. Check your connection and try again.')); }
  });

  // Load once when shown.
  useEffect(() => { void load(); }, []);

  const cancel = () => run(async () => {
    try {
      await cancelDeletion(username, password);
      if (live.current) cancelled.current();
    } catch (cause) {
      if (!live.current) return;
      // A lost response may hide a successful cancellation: settle it by reading, never by resending.
      if (statusOf(cause) !== 429 && await readStatus().catch(() => false)) return;
      if (live.current) setError(failureText(cause, 'Could not cancel the deletion. Check your connection and try again.'));
    }
  });

  return (
    <Modal transparent visible animationType="fade" onRequestClose={() => { if (!flight.current) onClose(); }}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.title}>Account deletion pending</Text>
          <Text style={styles.body}>
            {deadline
              ? `This account will be permanently deleted after ${new Date(deadline).toLocaleString()}. Cancel the deletion before then to keep it.`
              : 'This account is scheduled for deletion.'}
          </Text>
          {!!error && <Text style={styles.error} accessibilityRole="alert">{error}</Text>}
          {deadline
            ? <GlassButton title="Cancel deletion" onPress={() => void cancel()} loading={busy} disabled={busy} />
            : <GlassButton title="Try again" onPress={() => void load()} loading={busy} disabled={busy} />}
          <GlassButton title="Close" variant="secondary" onPress={onClose} disabled={busy} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.75)' },
  card: { backgroundColor: Theme.colors.surface, borderRadius: 16, padding: 24, gap: 12 },
  title: { color: Theme.colors.textPrimary, fontSize: 20, fontWeight: '700' },
  body: { color: Theme.colors.textSecondary, fontSize: 14, lineHeight: 20 },
  error: { color: Theme.colors.danger, fontSize: 14 },
});
