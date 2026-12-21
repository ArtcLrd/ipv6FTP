import React, { useEffect, useState } from 'react';
import { usePreventRemove } from '@react-navigation/native';
import { BackHandler, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { ScreenLayout } from '../components/ScreenLayout';
import { GlassInput } from '../components/GlassInput';
import { GlassButton } from '../components/GlassButton';
import { RecoveryCodesPanel } from '../components/RecoveryCodesPanel';
import { Theme } from '../theme';
import { useRecoveryFlow } from '../modules/account/recoveryFlow';

/**
 * Account recovery: identify, prove (saved code or emailed code), choose a new
 * password, then show the replacement saved codes. Success does not sign the
 * user in; every previous session and device is revoked, so they sign in again
 * and re-enroll this phone.
 */
export function RecoveryPage({ navigation }: any) {
  const flow = useRecoveryFlow();
  const { state } = flow;
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const mismatch = confirm.length > 0 && confirm !== password;

  useEffect(() => {
    if (state.step !== 'prove') setCode('');
    if (state.step !== 'reset' || state.uncertain === 'completion') {
      setPassword('');
      setConfirm('');
    }
  }, [state.step, state.uncertain]);

  // Leaving while the reset is in flight would drop the only response that holds the new codes,
  // and leaving the unsaved-code screen would lose them. Hold both until the user confirms.
  const resetInFlight = state.pending && state.step === 'reset';
  const unsavedCodes = state.step === 'codes' && !!state.codes;
  const protectedFromLeaving = resetInFlight || unsavedCodes;
  const [released, setReleased] = useState(false);
  const guarded = protectedFromLeaving && !released;
  // Supported guard: blocks every removal action (back, gesture, header, reset, replace, popToTop).
  usePreventRemove(guarded, () => {});
  useEffect(() => {
    if (!guarded) return undefined;
    // Also disable the swipe gesture and header back, and block hardware back.
    navigation.setOptions?.({ gestureEnabled: false, headerBackVisible: false });
    const back = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => {
      back.remove();
      navigation.setOptions?.({ gestureEnabled: true, headerBackVisible: true });
    };
  }, [guarded, navigation]);

  // Release the guard first; leave only once it has been lifted so the intended exit is not blocked.
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!leaving || guarded) return;
    setLeaving(false);
    if (navigation.reset) {
      navigation.reset({ index: 0, routes: [{ name: 'Login' }] });
      return;
    }
    navigation.navigate('Login');
  }, [leaving, guarded, navigation]);
  const finish = () => {
    setReleased(true);
    setLeaving(true);
  };
  const startOver = () => {
    setCode('');
    setPassword('');
    setConfirm('');
    setIdentifier('');
    flow.restart();
  };

  return (
    <ScreenLayout scrollable contentStyle={styles.content}>
      {state.uncertain === 'completion' ? (
        <View>
          <Text style={styles.title}>Check your sign-in</Text>
          <Text style={styles.body} accessibilityRole="alert">
            The result is uncertain and the password may have changed. If signing in with your new password fails, your old password may still work. You can restart recovery with another unused code; do not replay this recovery request.
          </Text>
          <GlassButton title="Go to sign in" onPress={finish} />
        </View>
      ) : state.step === 'identify' && (
        <View>
          <Text style={styles.title}>Recover your account</Text>
          <Text style={styles.body}>
            {state.method === 'saved_code'
              ? 'Enter your username, then one of the recovery codes you saved.'
              : 'Enter the recovery email on your account. If it is verified, we will send a code.'}
          </Text>
          <GlassInput
            label={state.method === 'saved_code' ? 'Username' : 'Recovery email'}
            value={identifier}
            onChangeText={setIdentifier}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType={state.method === 'email' ? 'email-address' : 'default'}
            placeholder={state.method === 'email' ? 'Recovery email' : 'Username'}
          />
          <GlassButton title="Continue" loading={state.pending} disabled={!identifier.trim()} onPress={() => void flow.begin(identifier.trim())} />
          {state.uncertain === 'proof' && <Text style={styles.error} accessibilityRole="alert">{state.error}</Text>}
        </View>
      )}

      {state.step === 'prove' && (
        <View>
          <Text style={styles.title}>{state.method === 'saved_code' ? 'Enter a recovery code' : 'Enter the emailed code'}</Text>
          <Text style={styles.body}>
            {state.method === 'saved_code'
              ? 'Each saved code works once.'
              : 'If that address is verified on an account, a code was sent. It expires in 10 minutes.'}
          </Text>
          <GlassInput label="Code" value={code} onChangeText={setCode} autoCapitalize="characters" autoCorrect={false} placeholder="Code" />
          <GlassButton title="Verify" loading={state.pending} disabled={code.trim().length < 8} onPress={() => void flow.prove(code.trim())} />
          <TouchableOpacity onPress={startOver}><Text style={styles.link}>Start over</Text></TouchableOpacity>
        </View>
      )}

      {state.step === 'reset' && (
        <View>
          <Text style={styles.title}>Choose a new password</Text>
          <Text style={styles.body}>Use at least 15 characters. A passphrase works well. You will be signed out everywhere.</Text>
          <GlassInput label="New password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" placeholder="New password" />
          <GlassInput label="Confirm password" value={confirm} onChangeText={setConfirm} secureTextEntry autoCapitalize="none" placeholder="Confirm password" error={mismatch ? 'Passwords do not match' : undefined} />
          <GlassButton
            title="Reset password"
            loading={state.pending}
            disabled={Array.from(password).length < 15 || password !== confirm}
            onPress={() => void flow.complete(password)}
          />
          {resetInFlight
            ? <Text style={styles.body} accessibilityRole="alert">Resetting your password. Stay on this screen until your new recovery codes appear.</Text>
            : <TouchableOpacity onPress={startOver}><Text style={styles.link}>Start over</Text></TouchableOpacity>}
        </View>
      )}

      {state.step === 'codes' && state.codes && (
        <View>
          <Text style={styles.body}>After saving these codes, sign in with your new password and finish enrolling this phone. During setup, use one code from this set; you do not need to generate another set.</Text>
          <RecoveryCodesPanel codes={state.codes} confirmLabel="Go to sign in" onConfirmed={finish} />
        </View>
      )}

      {!!state.error && !state.uncertain && <Text style={styles.error} accessibilityRole="alert">{state.error}</Text>}

      {state.step !== 'codes' && state.uncertain !== 'completion' && !resetInFlight && (
        <TouchableOpacity onPress={() => navigation.goBack?.()}><Text style={styles.link}>Back to sign in</Text></TouchableOpacity>
      )}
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
