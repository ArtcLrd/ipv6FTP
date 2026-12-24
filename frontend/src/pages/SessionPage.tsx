import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { ConfirmModal } from '../components/ConfirmModal';
import { NeuButton } from '../components/NeuButton';
import { ScreenLayout } from '../components/ScreenLayout';
import { AccountSession, listSessions } from '../modules/account/api';
import { logoutEverywhere } from '../modules/auth/api';
import { Theme } from '../theme';

export function SessionPage({ navigation }: any) {
  const [session, setSession] = useState<AccountSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmVisible, setConfirmVisible] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const current = (await listSessions()).find((item) => item.current);
      if (!mounted.current) return;
      setSession(current ?? null);
      if (!current) setError('This phone’s session was not listed.');
    } catch {
      if (mounted.current) setError('Could not load session details.');
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  // The root navigator replaces this screen as soon as sign-out starts.
  const signOut = () => {
    setConfirmVisible(false);
    void logoutEverywhere().catch(() => undefined);
  };

  return <ScreenLayout scrollable contentStyle={styles.content}>
    <Text style={styles.title}>Session</Text>
    <Text style={styles.body}>Your account can be active on one phone at a time.</Text>
    {loading && <ActivityIndicator color={Theme.colors.accent} />}
    {!loading && session && (
      <View>
        <Text style={styles.label}>This phone</Text>
        <Text style={styles.body}>Signed in {new Date(session.issued_at).toLocaleString()}</Text>
        <Text style={styles.body}>Expires {new Date(session.expires_at).toLocaleString()}</Text>
      </View>
    )}
    {!!error && (
      <View>
        <Text style={styles.error} accessibilityRole="alert">{error}</Text>
        <TouchableOpacity onPress={() => void load()}><Text style={styles.link}>Try again</Text></TouchableOpacity>
      </View>
    )}
    <Text style={styles.body}>Signing out everywhere ends every session for your account, including this phone.</Text>
    <NeuButton title="Sign out everywhere" variant="destructive" onPress={() => setConfirmVisible(true)} />
    <TouchableOpacity onPress={() => navigation.goBack()}><Text style={styles.link}>Back</Text></TouchableOpacity>
    <ConfirmModal
      visible={confirmVisible}
      title="Sign out everywhere?"
      message="This ends every session, including this phone. You will need your password to sign in again."
      confirmLabel="Sign out"
      confirmVariant="destructive"
      onConfirm={signOut}
      onCancel={() => setConfirmVisible(false)}
    />
  </ScreenLayout>;
}

const styles = StyleSheet.create({
  content: { padding: 24, gap: 12 },
  title: { color: Theme.colors.textPrimary, fontSize: 22, fontWeight: '700', marginBottom: 8 },
  label: { color: Theme.colors.textPrimary, fontSize: 16, fontWeight: '600', marginBottom: 4 },
  body: { color: Theme.colors.textSecondary, fontSize: 14, lineHeight: 20 },
  link: { color: Theme.colors.accent, fontSize: 14, textAlign: 'center', marginTop: 16 },
  error: { color: Theme.colors.danger, fontSize: 14, marginTop: 12 },
});
