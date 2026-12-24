import React, { useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { GlassButton } from '../components/GlassButton';
import { GlassInput } from '../components/GlassInput';
import { RecoveryCodesPanel } from '../components/RecoveryCodesPanel';
import { ScreenLayout } from '../components/ScreenLayout';
import { acknowledgeRecoveryCodes, regenerateRecoveryCodes, requestFreshAuth } from '../modules/account/api';
import { activateSetup, logout } from '../modules/auth/api';
import { currentIdentityGeneration, assertIdentityGeneration } from '../modules/auth/generation';
import { Theme } from '../theme';

export function AccountSetupPage() {
  const [password, setPassword] = useState('');
  const [savedCode, setSavedCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [regenerationOpen, setRegenerationOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);

  const run = async (work: () => Promise<void>) => {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setError('');
    try { await work(); }
    catch { setError('Could not complete setup. Check your connection and credentials, then try again.'); }
    finally { flight.current = false; setBusy(false); }
  };

  const generate = () => run(async () => {
    const generation = currentIdentityGeneration();
    const grant = await requestFreshAuth(password, 'recovery_codes');
    assertIdentityGeneration(generation);
    const next = await regenerateRecoveryCodes(grant);
    assertIdentityGeneration(generation);
    setPassword('');
    setSavedCode('');
    setRegenerationOpen(false);
    setCodes(next);
  });

  const activate = () => run(async () => {
    await activateSetup();
    setAcknowledged(false);
    setSavedCode('');
    setPassword('');
    setCodes(null);
  });

  const acknowledgeSavedCode = () => run(async () => {
    const code = savedCode.trim();
    if (!code) return;
    const generation = currentIdentityGeneration();
    await acknowledgeRecoveryCodes(code);
    assertIdentityGeneration(generation);
    setSavedCode('');
    setAcknowledged(true);
    await activateSetup();
    setAcknowledged(false);
  });

  const confirm = () => run(async () => {
    if (!codes?.length) return;
    const generation = currentIdentityGeneration();
    await acknowledgeRecoveryCodes(codes[0]);
    assertIdentityGeneration(generation);
    setCodes(null);
    setPassword('');
    setAcknowledged(true);
    await activateSetup();
    setAcknowledged(false);
  });

  const signOut = () => {
    setSavedCode('');
    setPassword('');
    setCodes(null);
    void logout().catch(() => undefined);
  };

  return (
    <ScreenLayout scrollable contentStyle={styles.content}>
      {codes ? (
        <RecoveryCodesPanel codes={codes} onConfirmed={confirm} busy={busy} confirmLabel="Finish setup" />
      ) : acknowledged ? (
        <View>
          <Text style={styles.title}>Recovery code confirmed</Text>
          <Text style={styles.body}>Finish activating your account. Your saved recovery-code set was not replaced.</Text>
          <GlassButton title="Finish setup" onPress={activate} disabled={busy} loading={busy} />
        </View>
      ) : (
        <View>
          <Text style={styles.title}>Set up account recovery</Text>
          <Text style={styles.body}>If you just reset your password, save the new set shown during recovery, then sign in and enroll this phone. Enter one unused code from that set below to confirm setup. Any unused code from the current set is accepted; confirmation does not consume it or replace the set, so that code remains available for one later recovery. If this is your first setup and no codes have been issued, generate your first set below. If you lost your set, generating a replacement invalidates the previous codes.</Text>
          <GlassInput label="One recovery code" value={savedCode} onChangeText={setSavedCode} autoCapitalize="characters" autoCorrect={false} placeholder="Saved recovery code" />
          <GlassButton title="Continue with saved code" onPress={acknowledgeSavedCode} disabled={savedCode.trim().length < 8 || busy} loading={busy} />
          <TouchableOpacity testID="generateRecoveryCodesLink" disabled={busy} onPress={() => setRegenerationOpen((open) => !open)}>
            <Text style={styles.link}>Generate or replace my recovery-code set</Text>
          </TouchableOpacity>
          {regenerationOpen && (
            <View>
              <Text style={styles.body}>Generating a new set invalidates all codes from your previous set. Use this only if you lost or are unsure about that set. Confirm your password to continue.</Text>
              <GlassInput label="Password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" placeholder="Password" />
              <GlassButton title="Generate a replacement set" onPress={generate} disabled={!password || busy} loading={busy} />
            </View>
          )}
          <Text style={styles.body}>Retry activation only if this account has already acknowledged its recovery-code set.</Text>
          <TouchableOpacity disabled={busy} onPress={activate}>
            <Text style={styles.link}>Retry activation</Text>
          </TouchableOpacity>
        </View>
      )}
      {!!error && <Text style={styles.error} accessibilityRole="alert">{error}</Text>}
      <TouchableOpacity disabled={busy} onPress={signOut}><Text style={styles.link}>Sign out</Text></TouchableOpacity>
    </ScreenLayout>
  );
}

const styles = StyleSheet.create({
  content: { padding: 24, gap: 12 },
  title: { color: Theme.colors.textPrimary, fontSize: 22, fontWeight: '700', marginBottom: 8 },
  body: { color: Theme.colors.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: 16 },
  link: { color: Theme.colors.accent, fontSize: 14, textAlign: 'center', marginTop: 16 },
  error: { color: Theme.colors.danger, fontSize: 14, marginTop: 12 },
});
