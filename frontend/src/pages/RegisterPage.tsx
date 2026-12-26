import React, { useState, useEffect, useRef } from "react";
import {
  View,
  Text,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Animated,
  Dimensions,
  BackHandler,
} from "react-native";
import { useRegister, useUsernameAvailability } from "../modules/auth/hooks";
import { getApiErrorMessage } from "../core/api/errors";
import { Theme } from "../theme";
import { BrandColors } from "../theme/colors";
import { GlassInput } from "../components/GlassInput";
import { GlassButton } from "../components/GlassButton";
import { GridBackground } from "../components/GridBackground";
import { Ionicons } from "@expo/vector-icons";
import { InlineError } from "../components/InlineError";
import { CredentialStorageError } from "../core/storage/secure";
import axios from "axios";
import { ZodError } from "zod";
import { newPassword, newUsername } from '../core/api/contractsV2';

const { width: SCREEN_W } = Dimensions.get("window");
const CARD_W = Math.min(SCREEN_W * 0.88, 400);
const CARD_PADDING = 28;
const isEnrollmentUncertain = (error: unknown): boolean => error instanceof Error && error.name === 'EnrollmentUncertainError';

export function RegisterPage({ navigation, route }: any) {
  const [errorMessage, setErrorMessage] = useState('');
  const [availabilityMessage, setAvailabilityMessage] = useState('');
  const [finishPending, setFinishPending] = useState(false);
  const [enrollmentPending, setEnrollmentPending] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [username, setUsername] = useState(route?.params?.username ?? '');
  const [password, setPassword] = useState("");
  const attempt = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const availabilityController = useRef<AbortController | null>(null);
  const registerMutation = useRegister();
  const availabilityMutation = useUsernameAvailability();

  const fadeAnim = useRef(new Animated.Value(0)).current;
  const slideAnim = useRef(new Animated.Value(40)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(fadeAnim, {
        toValue: 1,
        duration: 700,
        useNativeDriver: true,
      }),
      Animated.spring(slideAnim, {
        toValue: 0,
        friction: 9,
        tension: 45,
        useNativeDriver: true,
      }),
    ]).start();
  }, [fadeAnim, slideAnim]);

  const handleAvailabilityCheck = () => {
    const checkedUsername = username.trim();
    if (!newUsername.safeParse(checkedUsername.toLowerCase()).success) {
      setAvailabilityMessage('Use 3–30 letters, numbers or underscores before checking.');
      return;
    }
    availabilityController.current?.abort();
    const requestController = new AbortController();
    availabilityController.current = requestController;
    const requestID = ++attempt.current;
    setAvailabilityMessage('Checking availability…');
    availabilityMutation.mutate({ username: checkedUsername.toLowerCase(), signal: requestController.signal }, {
      onSuccess: (result) => {
        if (requestController.signal.aborted || attempt.current !== requestID || username.trim() !== checkedUsername) return;
        setAvailabilityMessage(result.available ? 'Username is available now; it may be claimed before you create the account.' : 'This username is unavailable.');
      },
      onError: (error) => {
        if (requestController.signal.aborted || attempt.current !== requestID || username.trim() !== checkedUsername) return;
        setAvailabilityMessage(getApiErrorMessage(error, 'Availability could not be checked. You can still submit; registration is authoritative.'));
      },
    });
  };

  const cancelEnrollment = () => {
    if (finishPending) return;
    attempt.current += 1;
    controller.current?.abort();
    controller.current = null;
    registerMutation.reset();
    setFinishPending(false);
    setEnrollmentPending(false);
    navigation.navigate('Login', { notice: 'Registration may have started. Sign in with your password to resume setup before trying registration again.' });
  };

  useEffect(() => {
    if (!finishPending) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => true);
    const beforeRemove = navigation.addListener?.('beforeRemove', (event: any) => event.preventDefault());
    return () => { back.remove(); beforeRemove?.(); };
  }, [finishPending, navigation]);
  useEffect(() => () => { availabilityController.current?.abort(); controller.current?.abort(); }, []);

  const handleRegister = () => {
    if (registerMutation.isPending || controller.current) return;
    setErrorMessage('');
    if (!newUsername.safeParse(username.trim().toLowerCase()).success) {
      setErrorMessage('Use 3–30 letters, numbers or underscores for your username.');
      return;
    }
    if (!newPassword.safeParse(password).success) {
      setErrorMessage('Password must be 15–128 characters and at most 512 bytes.');
      return;
    }
    const attemptID = ++attempt.current;
    const requestController = new AbortController();
    controller.current = requestController;
    setFinishPending(false);
    setEnrollmentPending(true);
    let accountCreated = false;
    registerMutation.mutate(
      { username: username.trim(), password, signal: requestController.signal,
        onFinishDispatched: () => { if (attempt.current === attemptID) setFinishPending(true); },
        onAccountCreated: () => { accountCreated = true; } },
      {
        onSuccess: () => { if (attempt.current === attemptID) { controller.current = null; setEnrollmentPending(false); } },
        onError: (error) => {
          if (attempt.current !== attemptID) return;
          controller.current = null;
          setFinishPending(false);
          setEnrollmentPending(false);
          const uncertain = accountCreated || error instanceof CredentialStorageError || isEnrollmentUncertain(error) || error instanceof ZodError ||
            (axios.isAxiosError(error) && (!error.response || error.response.status >= 500));
          setNeedsSignIn(uncertain);
          setErrorMessage(error instanceof CredentialStorageError
            ? 'Your account may have been created, but this device could not save the session. Unlock your device, then try signing in.'
            : accountCreated
            ? 'Your account was created, but setup did not finish. Sign in with your password to continue. If that is refused, wait a minute and try again.'
            : (error instanceof ZodError || (axios.isAxiosError(error) && (!error.response || error.response.status >= 500)))
            ? 'Registration could not be confirmed. Your account may have been created; check your connection and try signing in before registering again.'
            : getApiErrorMessage(error, 'Registration failed. Check your connection and try again.'));
        },
      },
    );
  };

  return (
    <GridBackground>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.kav}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContainer}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* ── Brand Header ───────────────────────────────────────────────── */}
          <Animated.View
            style={[
              styles.headerContainer,
              { opacity: fadeAnim, transform: [{ translateY: slideAnim }] },
            ]}
          >
            <View style={styles.lightningWrap}>
              <Ionicons
                name="flash-outline"
                size={56}
                color="#FBBF24"
                style={styles.neonIcon}
              />
            </View>
            <Text style={styles.title}>VoIPv6</Text>
            <Text style={styles.subtitle}>CREATE YOUR PROFILE</Text>
          </Animated.View>

          {/* ── Glass Card ─────────────────────────────────────────────────── */}
          <Animated.View
            style={[
              styles.cardShell,
              { opacity: fadeAnim, transform: [{ translateY: slideAnim }] },
            ]}
          >
            <View style={styles.cardWrapper}>
              <View
                style={[
                  StyleSheet.absoluteFill,
                  styles.cardBgOverlay,
                  { borderRadius: 22 },
                ]}
              />
              <View style={[StyleSheet.absoluteFill, styles.cardGlassFallback, { borderRadius: 22 }]} />

              <View style={styles.cardInner}>
                <View style={styles.stepContainer}>
                  <Text style={styles.cardTitle}>New Account</Text>
                  <Text style={styles.cardSubtitle}>Choose a username and password</Text>

                  {/* Username field */}
                  <View style={styles.inputGroup}>
                    <GlassInput
                      placeholder="Username (min 3 chars)"
                      value={username}
                      editable={!enrollmentPending}
                      onChangeText={(val) => {
                        availabilityController.current?.abort();
                        attempt.current += 1;
                        setUsername(val);
                        setNeedsSignIn(false);
                        setAvailabilityMessage('');
                        availabilityMutation.reset();
                      }}
                      autoCapitalize="none"
                      autoCorrect={false}
                      returnKeyType="next"
                    />
                    <InlineError type="validation" message="Username must be at least 3 characters." visible={username.length > 0 && username.trim().length < 3} />
                    <GlassButton title={availabilityMutation.isPending ? 'Checking…' : 'Check availability'} variant="secondary" onPress={handleAvailabilityCheck} disabled={availabilityMutation.isPending || enrollmentPending} />
                    {!!availabilityMessage && <Text accessibilityRole="text" style={styles.availabilityMessage}>{availabilityMessage}</Text>}
                  </View>

                  {/* Password field */}
                  <View style={styles.inputGroup}>
                    <GlassInput
                      placeholder="Password (min 15 chars)"
                      value={password}
                      editable={!enrollmentPending}
                      onChangeText={(val) => {
                        setPassword(val);
                      }}
                      secureTextEntry
                      autoFocus={false}
                      returnKeyType="done"
                      onSubmitEditing={handleRegister}
                    />
                    <InlineError
                      type="validation"
                        message="Password must be at least 15 characters."
                        visible={password.length > 0 && Array.from(password).length < 15}
                    />
                  </View>

                  <InlineError type="validation" message={errorMessage} visible={!!errorMessage} />

                  <View style={styles.spacer} />

                  <GlassButton
                    title="Create Account"
                    onPress={handleRegister}
                    disabled={
                      !username.trim() ||
                      !password ||
                      registerMutation.isPending || enrollmentPending || needsSignIn
                    }
                    loading={registerMutation.isPending || enrollmentPending}
                    rightIcon={
                      <Ionicons
                        name="sparkles-outline"
                        size={15}
                        color="#ffffff"
                      />
                    }
                  />
                  {needsSignIn && <GlassButton title="Sign in to reconcile" variant="secondary" onPress={() => navigation.navigate('Login')} />}
                  {enrollmentPending && !finishPending && <GlassButton title="Cancel enrollment" variant="secondary" onPress={cancelEnrollment} />}
                  {finishPending && <Text accessibilityRole="text" style={styles.availabilityMessage}>Finishing securely. Keep this screen open; if the result is uncertain, sign in again to reconcile.</Text>}

                  <View style={styles.flexSpacer} />

                  <View style={styles.dividerRow}>
                    <View style={styles.divider} />
                    <Text style={styles.dividerText}>or</Text>
                    <View style={styles.divider} />
                  </View>

                  <GlassButton
                    title="Back to sign in"
                    variant="secondary"
                    onPress={() => navigation.navigate("Login")}
                    disabled={finishPending}
                  />
                </View>
              </View>
            </View>
          </Animated.View>

          <Animated.Text style={[styles.footerTagline, { opacity: fadeAnim }]}>
            End-to-end encrypted · IPv6 native
          </Animated.Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </GridBackground>
  );
}

const styles = StyleSheet.create({
  kav: {
    flex: 1,
  },
  scrollContainer: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 20,
    paddingVertical: 56,
  },

  // ── Header ────────────────────────────────────────────────────────────────
  headerContainer: {
    alignItems: "center",
    marginBottom: 32,
  },
  lightningWrap: {
    marginBottom: 14,
  },
  neonIcon: {
    textShadowColor: "#FBBF24",
    textShadowOffset: { width: 0, height: 0 },
    textShadowRadius: 15,
  },
  title: {
    fontSize: 34,
    fontWeight: "800",
    color: "#FFFFFF",
    letterSpacing: -0.6,
  },
  subtitle: {
    fontSize: 11,
    color: BrandColors.balticBlue,
    letterSpacing: 2.5,
    fontWeight: "600",
    opacity: 0.85,
    marginTop: 8,
  },

  // ── Glass Card ────────────────────────────────────────────────────────────
  cardShell: {
    width: CARD_W,
    maxWidth: 400,
  },
  cardWrapper: {
    width: "100%",
    borderRadius: 22,
    borderWidth: 1.5,
    borderColor: Theme.colors.glassBorder,
    overflow: "hidden",
  },
  cardBgOverlay: {
    backgroundColor: "rgba(0, 24, 40, 0.60)",
  },
  cardGlassFallback: {
    backgroundColor: "rgba(7, 16, 19, 0.22)",
  },
  cardInner: {
    flex: 1,
    borderTopWidth: 1.5,
    borderLeftWidth: 1.5,
    borderTopColor: "rgba(255, 255, 255, 0.15)",
    borderLeftColor: "rgba(255, 255, 255, 0.10)",
    borderBottomWidth: 1.5,
    borderRightWidth: 1.5,
    borderBottomColor: "rgba(0, 0, 0, 0.8)",
    borderRightColor: "rgba(0, 0, 0, 0.6)",
    borderRadius: 22,
  },
  stepContainer: {
    padding: CARD_PADDING,
    paddingTop: 45,
    paddingBottom: 28,
    minHeight: 460,
  },

  cardTitle: {
    fontSize: 22,
    fontWeight: "700",
    color: "#FFFFFF",
    letterSpacing: -0.3,
    marginBottom: 6,
    textAlign: "center",
  },
  cardSubtitle: {
    fontSize: 14,
    color: "rgba(255,255,255,0.4)",
    marginBottom: 28,
    letterSpacing: 0.1,
    textAlign: "center",
  },

  inputGroup: {
    marginBottom: Theme.spacing.xs,
  },
  availabilityMessage: {
    color: 'rgba(255,255,255,0.78)',
    fontSize: 13,
    marginTop: 8,
    textAlign: 'center',
  },

  // ── Locked username display ───────────────────────────────────────────────
  lockedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: Theme.spacing.md,
    paddingHorizontal: 18,
    height: 52,
    borderRadius: Theme.roundness.pill,
    // Neumorphic extrusion
    borderTopWidth: 1,
    borderLeftWidth: 1,
    borderTopColor: "rgba(255, 255, 255, 0.12)",
    borderLeftColor: "rgba(255, 255, 255, 0.08)",
    borderBottomWidth: 1.5,
    borderRightWidth: 1.5,
    borderBottomColor: "rgba(0, 0, 0, 0.8)",
    borderRightColor: "rgba(0, 0, 0, 0.5)",
    backgroundColor: "rgba(0, 24, 40, 0.55)",
  },
  lockedField: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
  },
  lockedIcon: {
    opacity: 0.8,
  },
  lockedUsername: {
    fontSize: 16,
    fontWeight: "600",
    color: "#FFFFFF",
    letterSpacing: -0.2,
  },
  lockedBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: "rgba(1, 83, 141, 0.20)",
  },
  lockedBadgeText: {
    fontSize: 11,
    color: BrandColors.balticBlue,
    fontWeight: "700",
    letterSpacing: 0.3,
  },

  // ── Layout helpers ────────────────────────────────────────────────────────
  spacer: {
    height: 18,
  },
  flexSpacer: {
    flex: 1,
  },

  // ── Divider ────────────────────────────────────────────────────────────────
  dividerRow: {
    flexDirection: "row",
    alignItems: "center",
    marginVertical: 18,
    gap: 12,
  },
  divider: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255,255,255,0.30)",
  },
  dividerText: {
    fontSize: 12,
    color: "rgba(255,255,255,0.70)",
    fontWeight: "500",
    letterSpacing: 0.5,
  },

  // ── Error styles removed — errors are log-only (see logger)

  // ── Footer ─────────────────────────────────────────────────────────────────
  footerTagline: {
    marginTop: 28,
    fontSize: 11,
    color: Theme.colors.textMuted,
    letterSpacing: 0.8,
    textAlign: "center",
  },
});
