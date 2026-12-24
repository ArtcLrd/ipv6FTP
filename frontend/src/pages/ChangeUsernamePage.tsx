import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import axios from 'axios';
import { GlassButton } from '../components/GlassButton';
import { GlassInput } from '../components/GlassInput';
import { ScreenLayout } from '../components/ScreenLayout';
import { newUsername } from '../core/api/contractsV2';
import { getProfile } from '../modules/account/api';
import { confirmedRenameVersion, subscribeConfirmedRename } from '../modules/account/confirmedRename';
import { changeAccountUsername, confirmedRenameFor, normalizeUsername } from '../modules/account/usernameChange';
import { useAuthStore } from '../modules/auth/store';
import { Theme } from '../theme';

function rejectionMessage(error: unknown): string {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  const code = axios.isAxiosError(error) ? (error.response?.data as any)?.error?.code : undefined;
  if (status === 403) return 'Your password could not be verified. Please try again.';
  if (status === 409 && code === 'conflict') return 'That username is unavailable.';
  if (status === 400) return 'Choose a username different from your current one.';
  if (status === 429) return 'Too soon to change your username again. Usernames can change once every 30 days.';
  return 'Your username was not changed. Check your connection and try again.';
}

export function ChangeUsernamePage({ navigation }: any) {
  const snapshotName = useAuthStore((state) => state.user?.username);
  const principal = useAuthStore((state) => state.user?.id);
  // Re-render when a rename confirms, even if this page was unmounted and reopened while the request was in flight.
  useSyncExternalStore(subscribeConfirmedRename, confirmedRenameVersion);
  // A confirmed rename outranks a cached snapshot that still shows the old name; a newer snapshot outranks the cache.
  const confirmedName = confirmedRenameFor(principal, snapshotName);
  const currentName = confirmedName ?? snapshotName;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [nextChangeAt, setNextChangeAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);
  const mounted = useRef(true);

  // Display only; the server decides whether a change is allowed.
  const loadProfile = useCallback(async () => {
    try {
      const profile = await getProfile();
      if (mounted.current) setNextChangeAt(profile.next_username_change_at);
    } catch {
      if (mounted.current) setNextChangeAt(null);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadProfile();
    return () => { mounted.current = false; };
  }, [loadProfile]);

  const target = normalizeUsername(username);
  const valid = newUsername.safeParse(target).success && target !== currentName && target !== confirmedName;

  const submit = async () => {
    if (flight.current || !valid || !password) return;
    flight.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await changeAccountUsername(password, target);
      if (!mounted.current) return;
      setPassword('');
      if (result === 'changed') {
        setUsername('');
      } else {
        setError('The change could not be confirmed. Check your current username before trying again.');
      }
      void loadProfile();
    } catch (failure) {
      if (mounted.current) setError(rejectionMessage(failure));
    } finally {
      flight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const notice = confirmedName && !error ? `Your username is now ${confirmedName}.` : '';
  const cooldownUntil = nextChangeAt && new Date(nextChangeAt).getTime() > Date.now() ? new Date(nextChangeAt) : null;

  return <ScreenLayout scrollable contentStyle={styles.content}>
    <Text style={styles.title}>Change username</Text>
    <Text style={styles.body}>Current username: {currentName}</Text>
    <Text style={styles.body}>You can change it once every 30 days. Your previous names stay reserved for you, and you sign in with the new one.</Text>
    {cooldownUntil && <Text style={styles.body}>Next change available on {cooldownUntil.toLocaleDateString()}.</Text>}
    <View>
      <GlassInput label="New username" placeholder="New username" value={username} onChangeText={setUsername} autoCapitalize="none" autoCorrect={false} editable={!busy} />
      <Text style={styles.hint}>3–30 characters: letters, numbers and underscores.</Text>
      <GlassInput label="Password" placeholder="Password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" editable={!busy} />
      <GlassButton title="Change username" onPress={() => void submit()} disabled={!valid || !password || busy} loading={busy} />
    </View>
    {!!notice && <Text style={styles.notice} accessibilityRole="alert">{notice}</Text>}
    {!!error && <Text style={styles.error} accessibilityRole="alert">{error}</Text>}
    <TouchableOpacity disabled={busy} onPress={() => navigation.goBack()}><Text style={styles.link}>Back</Text></TouchableOpacity>
  </ScreenLayout>;
}

const styles = StyleSheet.create({
  content: { padding: 24, gap: 12 },
  title: { color: Theme.colors.textPrimary, fontSize: 22, fontWeight: '700', marginBottom: 8 },
  body: { color: Theme.colors.textSecondary, fontSize: 14, lineHeight: 20 },
  hint: { color: Theme.colors.textSecondary, fontSize: 12, marginBottom: 12 },
  notice: { color: Theme.colors.success, fontSize: 14, marginTop: 12 },
  link: { color: Theme.colors.accent, fontSize: 14, textAlign: 'center', marginTop: 16 },
  error: { color: Theme.colors.danger, fontSize: 14, marginTop: 12 },
});
