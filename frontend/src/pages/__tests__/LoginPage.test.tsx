import React from 'react';
jest.mock('../../modules/auth/api', () => ({ removeSignedOutProfile: jest.fn() }));
jest.mock('../../core/storage/secure', () => ({ readRetainedProfile: jest.fn().mockResolvedValue(null) }));
import { act, render, fireEvent, waitFor } from '@testing-library/react-native';
import { LoginPage } from '../LoginPage';
import { useLogin } from '../../modules/auth/hooks';
import { ERROR_COPY, AppError } from '../../core/api/appErrors';
import { Alert, BackHandler } from 'react-native';
import { readRetainedProfile } from '../../core/storage/secure';
import { removeSignedOutProfile } from '../../modules/auth/api';
import { useAuthStore } from '../../modules/auth/store';
import { logger } from '../../core/logger/logger';

jest.mock('../../modules/auth/hooks', () => ({ useLogin: jest.fn() }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('../../components/PendingDeletionModal', () => {
  const { Text } = require('react-native');
  return { PendingDeletionModal: ({ username, onCancelled }: any) => <Text onPress={onCancelled}>pending deletion for {username}</Text> };
});
jest.mock('../../components/GridBackground', () => ({ GridBackground: ({ children }: any) => children }));

describe('LoginPage', () => {
  let navigation: any;
  let mutate: jest.Mock;
  let reset: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    navigation = { navigate: jest.fn(), reset: jest.fn(), addListener: jest.fn(() => jest.fn()) };
    mutate = jest.fn();
    reset = jest.fn();
    (useLogin as jest.Mock).mockReturnValue({ mutate, isPending: false, isError: false, error: null, reset });
    useAuthStore.getState().clearAuth();
  });

  it('offers retry when retained-profile removal fails', async () => {
    (readRetainedProfile as jest.Mock).mockResolvedValueOnce({ principalId: 'one', scope: 'principal:one', username: 'alice' });
    (removeSignedOutProfile as jest.Mock).mockRejectedValueOnce(new Error('locked')).mockResolvedValueOnce(undefined);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = render(<LoginPage navigation={navigation} />);
    await waitFor(() => expect(view.getByText('Remove profile from this device')).toBeTruthy());
    fireEvent.press(view.getByText('Remove profile from this device'));
    alert.mock.calls[0][2]![1].onPress!();
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
    alert.mock.calls[1][2]![1].onPress!();
    await waitFor(() => expect(removeSignedOutProfile).toHaveBeenCalledTimes(2));
    alert.mockRestore();
  });

  it('uses explicit username-only sign-in without probing or auto-routing historical names', async () => {
    const view = render(<LoginPage navigation={navigation} />);
    const input = view.getByPlaceholderText('Username');
    fireEvent.changeText(input, 'Legacy.Name');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
    fireEvent.press(view.getByText('Sign In'));
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ username: 'Legacy.Name', password: 'password', signal: expect.anything() }), expect.any(Object));
    expect(navigation.navigate).not.toHaveBeenCalledWith('Register', expect.anything());
  });

  it('cancels pre-finish enrollment back to the sign-in entry', async () => {
    let variables: any;
    mutate.mockImplementation((args) => { variables = args; });
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
    fireEvent.press(view.getByText('Sign In'));
    fireEvent.press(view.getByText('Cancel'));
    expect(variables.signal.aborted).toBe(true);
    expect(view.getByPlaceholderText('Username')).toBeTruthy();
  });

  it('aborts and fences a pending sign-in when changing username', async () => {
    let variables: any;
    let callbacks: any;
    mutate.mockImplementation((args, options) => { variables = args; callbacks = options; });
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
    fireEvent.press(view.getByText('Sign In'));

    fireEvent.press(view.getByText('Not you?'));
    expect(variables.signal.aborted).toBe(true);
    expect(view.getByPlaceholderText('Username')).toBeTruthy();

    useAuthStore.getState().setSessionStatus('authenticated');
    callbacks.onSuccess();
    expect(navigation.reset).not.toHaveBeenCalled();
    expect(navigation.navigate).not.toHaveBeenCalledWith('MainTabs');
  });

  it('keeps enrollment progress bounded and non-dismissible after finish dispatch', async () => {
    mutate.mockImplementation((args) => args.onFinishDispatched());
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
    fireEvent.press(view.getByText('Sign In'));
    expect(view.getByText(/Finishing securely/)).toBeTruthy();
    expect(view.queryByText('Cancel')).toBeNull();
  });

  it('consumes Android and navigation back while enrollment finish is pending', async () => {
    let beforeRemoveListener: ((event: any) => void) | undefined;
    const preventDefault = jest.fn();
    navigation.addListener.mockImplementation((_event: string, listener: (event: any) => void) => {
      beforeRemoveListener = listener;
      return jest.fn();
    });
    const removeBackListener = jest.fn();
    let hardwareBackPress: (() => boolean) | undefined;
    const hardwareBackSpy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((eventName, listener) => {
      expect(eventName).toBe('hardwareBackPress');
      hardwareBackPress = listener as () => boolean;
      return { remove: removeBackListener };
    });

    try {
      mutate.mockImplementation((args) => args.onFinishDispatched());
      const view = render(<LoginPage navigation={navigation} />);
      fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
      fireEvent.press(view.getByText('Continue to sign in'));
      await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
      fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
      fireEvent.press(view.getByText('Sign In'));

      expect(view.getByText(/Finishing securely/)).toBeTruthy();
      expect(hardwareBackPress).toBeDefined();
      expect(hardwareBackPress!()).toBe(true);
      expect(beforeRemoveListener).toBeDefined();
      beforeRemoveListener!({ preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(1);
    } finally {
      hardwareBackSpy.mockRestore();
    }
  });

  it('shows resume guidance after cancelling account creation', () => {
    const view = render(<LoginPage navigation={navigation} route={{ params: { notice: 'Registration may have started. Sign in with your password to resume setup.' } }} />);
    expect(view.getByText(/Registration may have started/)).toBeTruthy();
  });

  it('offers a manual create-account route only', () => {
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.press(view.getByText('Create an account'));
    expect(navigation.navigate).toHaveBeenCalledWith('Register', { username: '' });
    expect(mutate).not.toHaveBeenCalled();
  });

  it('offers cancellation only for a pending deletion and then signs in again', async () => {
    let onError: ((error: unknown) => void) | undefined;
    mutate.mockImplementation((_variables, callbacks) => { onError = callbacks.onError; });
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
    fireEvent.press(view.getByText('Sign In'));
    act(() => onError!(new AppError('Authentication failed', 'auth', 'FORBIDDEN')));
    expect(view.queryByText(/pending deletion for/)).toBeNull();

    fireEvent.press(view.getByText('Sign In'));
    act(() => onError!(new AppError('pending', 'auth', 'deletion_pending')));
    fireEvent.press(view.getByText('pending deletion for alice'));
    expect(mutate).toHaveBeenCalledTimes(3);
    expect(mutate.mock.calls[2][0]).toEqual(expect.objectContaining({ username: 'alice', password: 'password' }));
  });

  it('does not send a handled sign-in failure to the error console', async () => {
    let onError: ((error: unknown) => void) | undefined;
    mutate.mockImplementation((_variables, callbacks) => { onError = callbacks.onError; });
    const errorLog = jest.spyOn(logger, 'error');
    const debugLog = jest.spyOn(logger, 'debug');
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'password');
    fireEvent.press(view.getByText('Sign In'));

    act(() => onError?.(new AppError('Authentication failed', 'auth', 'FORBIDDEN')));

    expect(errorLog).not.toHaveBeenCalled();
    expect(debugLog).toHaveBeenCalledWith('Sign in attempt failed');
    errorLog.mockRestore();
    debugLog.mockRestore();
  });

  it('reports sign-in errors and allows retry', async () => {
    const error = new AppError(ERROR_COPY.NETWORK_OFFLINE, 'network', 'OFFLINE');
    (useLogin as jest.Mock).mockReturnValue({ mutate, isPending: false, isError: true, error, reset });
    const view = render(<LoginPage navigation={navigation} />);
    fireEvent.changeText(view.getByPlaceholderText('Username'), 'alice');
    fireEvent.press(view.getByText('Continue to sign in'));
    await waitFor(() => expect(view.getByPlaceholderText('Password')).toBeTruthy());
    expect(view.getByText(ERROR_COPY.NETWORK_OFFLINE)).toBeTruthy();
    fireEvent.changeText(view.getByPlaceholderText('Password'), 'wrong');
    fireEvent.press(view.getByText('Sign In'));
    expect(mutate).toHaveBeenCalledTimes(1);
  });
});
