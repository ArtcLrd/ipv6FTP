import React, { useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import axios from 'axios';
import { ConfirmModal } from '../components/ConfirmModal';
import { GlassButton } from '../components/GlassButton';
import { GlassInput } from '../components/GlassInput';
import { ScreenLayout } from '../components/ScreenLayout';
import { requestAccountDeletion } from '../modules/account/deletion';
import { Theme } from '../theme';

export function DeleteAccountPage({ navigation }: any) {
  const [password, setPassword] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);

  const submit = async () => {
    setConfirming(false);
    if (flight.current || !password) return;
    flight.current = true;
    setBusy(true);
    setError('');
    try {
      await requestAccountDeletion(password);
      setPassword('');
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 403) setError('The password could not be verified. Please try again.');
      else if (status === 409) setError('Account deletion is not available right now. Your account has not been changed.');
      else if (status === 429) setError('Too many attempts. Wait a minute, then try again.');
      else setError('Could not schedule the deletion. Check your connection and try again.');
    } finally {
      flight.current = false;
      setBusy(false);
    }
  };

  return <ScreenLayout scrollable contentStyle={styles.content}>
    <View>
      <Text style={styles.title}>Delete your account</Text>
      <Text style={styles.body}>You are signed out immediately. You have 7 days to sign in and cancel.</Text>
      <Text style={styles.body}>After that you cannot cancel, and the account is permanently deleted and cannot be recovered. The deletion itself can finish later, for example during server maintenance. Your username, and any you used before, can never be registered again.</Text>
      <GlassInput label="Password" placeholder="Password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" />
      {!!error && <Text style={styles.error} accessibilityRole="alert">{error}</Text>}
      <GlassButton title="Delete account" variant="destructive" onPress={() => setConfirming(true)} loading={busy} disabled={busy || !password} />
      <TouchableOpacity disabled={busy} onPress={() => navigation.goBack()}><Text style={styles.link}>Keep my account</Text></TouchableOpacity>
    </View>
    <ConfirmModal
      visible={confirming}
      title="Schedule deletion?"
      message="You will be signed out now. You have 7 days to cancel. After that the account is permanently deleted, which can take longer to finish."
      confirmLabel="Schedule deletion"
      confirmVariant="destructive"
      onConfirm={() => void submit()}
      onCancel={() => setConfirming(false)}
    />
  </ScreenLayout>;
}

const styles = StyleSheet.create({
  content: { padding: 24 },
  title: { color: Theme.colors.textPrimary, fontSize: 22, fontWeight: '700', marginBottom: 8 },
  body: { color: Theme.colors.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: 16 },
  link: { color: Theme.colors.accent, fontSize: 14, textAlign: 'center', marginTop: 16 },
  error: { color: Theme.colors.danger, fontSize: 14, marginBottom: 12 },
});
