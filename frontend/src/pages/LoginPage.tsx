import React, { useState, useRef, useCallback, useEffect } from "react";
import { Alert, BackHandler } from 'react-native';
import { readRetainedProfile } from '../core/storage/secure';
import { removeSignedOutProfile } from '../modules/auth/api';
import { useLogin } from "../modules/auth/hooks";
import { getApiErrorMessage, normalizeError } from "../core/api/appErrors";
import { PendingDeletionModal } from '../components/PendingDeletionModal';
import { logger } from "../core/logger/logger";
import { LoginPageView, LoginPageViewRef } from "./LoginPageView";
import { useAuthStore } from '../modules/auth/store';

export function LoginPage({ navigation, route }: any) {
  const [step, setStep] = useState<"username" | "password">("username");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [hasRetainedProfile, setHasRetainedProfile] = useState(false);
  const [finishPending, setFinishPending] = useState(false);
  const [attemptPending, setAttemptPending] = useState(false);
  const [deletionPending, setDeletionPending] = useState(false);
  const attempt = useRef(0);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => { void readRetainedProfile().then((profile) => setHasRetainedProfile(!!profile)).catch(() => setHasRetainedProfile(true)); }, []);
  const tryRemoveProfile = useCallback(async () => {
    try {
      await removeSignedOutProfile();
      setHasRetainedProfile(false);
    } catch {
      if (useAuthStore.getState().sessionStatus === 'signed_out') {
        Alert.alert('Could not remove profile', 'Unlock secure storage and try again.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Retry', onPress: () => { void tryRemoveProfile(); } },
        ]);
      }
    }
  }, []);

  const viewRef = useRef<LoginPageViewRef>(null);
  const loginMutation = useLogin();

  const handleContinue = useCallback(() => {
    const trimmed = username.trim();
    if (!trimmed) {
      viewRef.current?.triggerShake();
      return;
    }
    viewRef.current?.transitionToPassword(() => setStep("password"));
  }, [username]);

  const handleLogin = useCallback(() => {
    if (!password || loginMutation.isPending || controller.current) {
      viewRef.current?.triggerShake();
      return;
    }
    const attemptID = ++attempt.current;
    const requestController = new AbortController();
    controller.current = requestController;
    setFinishPending(false);
    setAttemptPending(true);
    loginMutation.mutate(
      { username: username.trim(), password, signal: requestController.signal,
        onFinishDispatched: () => { if (attempt.current === attemptID) setFinishPending(true); } },
      {
        onSuccess: () => {
          if (attempt.current !== attemptID || requestController.signal.aborted) return;
          controller.current = null;
          setFinishPending(false);
          setAttemptPending(false);
          if (useAuthStore.getState().sessionStatus !== 'authenticated') return;
          if (typeof navigation.reset === "function") navigation.reset({ index: 0, routes: [{ name: "MainTabs" }] });
          else navigation.navigate("MainTabs");
        },
        onError: (error) => {
          if (attempt.current !== attemptID) return;
          setFinishPending(false);
          setAttemptPending(false);
          controller.current = null;
          logger.debug("Sign in attempt failed");
          if (normalizeError(error).code === 'deletion_pending') setDeletionPending(true);
          else viewRef.current?.triggerShake();
        },
      }
    );
  }, [password, loginMutation, username, navigation]);

  const cancelLogin = useCallback(() => {
    if (finishPending) return;
    attempt.current += 1;
    controller.current?.abort();
    controller.current = null;
    setFinishPending(false);
    setAttemptPending(false);
    loginMutation.reset();
    viewRef.current?.resetToUsername(() => { setStep('username'); setPassword(''); });
  }, [finishPending, loginMutation]);

  useEffect(() => {
    if (!finishPending) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => true);
    const beforeRemove = navigation.addListener?.('beforeRemove', (event: any) => event.preventDefault());
    return () => { back.remove(); beforeRemove?.(); };
  }, [finishPending, navigation]);

  useEffect(() => () => controller.current?.abort(), []);

  const handleBackToUsername = useCallback(() => {
    cancelLogin();
  }, [cancelLogin]);

  const handleRegister = useCallback(() => navigation.navigate("Register", { username: "" }), [navigation]);
  const isPending = loginMutation.isPending || attemptPending;
  const usernameError = !username.trim() ? null : null;
  const passwordError = loginMutation.isError
    ? getApiErrorMessage(loginMutation.error, "Sign in could not be completed. Check your credentials and connection.")
    : null;

  return (
    <>
    {deletionPending && <PendingDeletionModal
      username={username.trim()}
      password={password}
      onCancelled={() => { setDeletionPending(false); handleLogin(); }}
      onClose={() => { setDeletionPending(false); cancelLogin(); }}
    />}
    <LoginPageView
      ref={viewRef}
      username={username}
      setUsername={setUsername}
      password={password}
      setPassword={(val) => { setPassword(val); loginMutation.reset(); }}
      step={step}
      isPending={isPending}
      finishPending={finishPending}
      usernameError={usernameError}
      passwordError={passwordError}
      entryNotice={route?.params?.notice ?? null}
      onContinue={handleContinue}
      onLogin={handleLogin}
      onCancelLogin={cancelLogin}
      onRegister={handleRegister}
      onBackToUsername={handleBackToUsername}
      onForgotPassword={() => navigation.navigate("Recovery")}
      onRemoveProfile={hasRetainedProfile ? () => Alert.alert('Remove profile from this device?', 'This removes the saved keys and trusted peers for this profile.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove profile', style: 'destructive', onPress: () => { void tryRemoveProfile(); } },
      ]) : undefined}
    />
    </>
  );
}
