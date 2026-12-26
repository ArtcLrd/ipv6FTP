import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { BackHandler } from 'react-native';
import { RegisterPage } from '../RegisterPage';
import { useRegister, useUsernameAvailability } from '../../modules/auth/hooks';
import { AppError } from '../../core/api/appErrors';
import { CredentialStorageError } from '../../core/storage/secure';
import { AxiosError } from 'axios';

jest.mock('../../modules/auth/hooks', () => ({ useRegister: jest.fn(), useUsernameAvailability: jest.fn() }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('../../components/GridBackground', () => ({ GridBackground: ({ children }: any) => children }));

function setup(register = jest.fn(), availability = jest.fn(), navigation: any = { navigate: jest.fn(), addListener: jest.fn(() => jest.fn()) }) {
  (useRegister as jest.Mock).mockReturnValue({ mutate: register, isPending: false, reset: jest.fn() });
  (useUsernameAvailability as jest.Mock).mockReturnValue({ mutate: availability, isPending: false, reset: jest.fn() });
  const screen = render(<RegisterPage navigation={navigation} route={{ params: { username: 'alice' } }} />);
  return { screen, navigation, register, availability };
}

it('keeps the username editable and explains a name claimed after the advisory check', () => {
  const register = jest.fn((_args, options) => options.onError(new AppError('Username already exists.', 'validation', 'CONFLICT')));
  const availability = jest.fn((_args, options) => options.onSuccess({ available: true }));
  const { screen } = setup(register, availability);
  const username = screen.getByPlaceholderText('Username (min 3 chars)');
  fireEvent.changeText(username, 'alice');
  fireEvent.press(screen.getByText('Check availability'));
  expect(availability).toHaveBeenCalledWith(expect.objectContaining({ username: 'alice', signal: expect.anything() }), expect.any(Object));
  expect(screen.getByText(/available now/)).toBeTruthy();
  fireEvent.changeText(username, 'alice2');
  expect(screen.queryByText(/available now/)).toBeNull();
  fireEvent.changeText(username, 'alice');
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ username: 'alice', signal: expect.anything() }), expect.any(Object));
  expect(screen.getByText('Username already exists.')).toBeTruthy();
});

it('does not display an availability result for an edited username after a late response', () => {
  let complete!: (result: { available: boolean }) => void;
  let variables: any;
  const availability = jest.fn((args, options) => { variables = args; complete = options.onSuccess; });
  const { screen } = setup(jest.fn(), availability);
  const username = screen.getByPlaceholderText('Username (min 3 chars)');
  fireEvent.press(screen.getByText('Check availability'));
  fireEvent.changeText(username, 'bob');
  expect(variables.signal.aborted).toBe(true);
  complete({ available: true });
  expect(screen.queryByText(/available now/)).toBeNull();
});

it.each([
  [new AxiosError('offline', 'ERR_NETWORK'), /Availability could not be checked|offline/i],
  [new AppError('Too many attempts. Try again in 10 seconds.', 'server', 'rate_limited'), /Too many attempts/],
  [new AppError('Our servers are experiencing issues.', 'server', 'INTERNAL_SERVER_ERROR'), /servers are experiencing issues/],
])('treats advisory check failure as non-authoritative and leaves submit enabled', (error, message) => {
  const availability = jest.fn((_args, options) => options.onError(error));
  const register = jest.fn();
  const { screen } = setup(register, availability);
  fireEvent.press(screen.getByText('Check availability'));
  expect(screen.getByText(message)).toBeTruthy();
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(register).toHaveBeenCalled();
});

it('prevents duplicate registration dispatch while an attempt is active', () => {
  const register = jest.fn();
  const { screen } = setup(register);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(register).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Create Account')).toBeNull();
});

it('cancels enrollment before finish and returns to sign-in entry', () => {
  let variables: any;
  const register = jest.fn((args) => { variables = args; });
  const { screen, navigation } = setup(register);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  fireEvent.press(screen.getByText('Cancel enrollment'));
  expect(variables.signal.aborted).toBe(true);
  expect(navigation.navigate).toHaveBeenCalledWith('Login', { notice: expect.stringMatching(/sign in with your password to resume setup/i) });
});

it('locks entry navigation during finish dispatch and displays reconciliation guidance', () => {
  const register = jest.fn((args) => args.onFinishDispatched());
  const { screen, navigation } = setup(register);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(screen.getByText(/Finishing securely/)).toBeTruthy();
  expect(screen.queryByText('Cancel enrollment')).toBeNull();
  fireEvent.press(screen.getByText('Back to sign in'));
  expect(navigation.navigate).not.toHaveBeenCalled();
});

it('consumes Android and navigation back while enrollment finish is pending', () => {
  let beforeRemoveListener: ((event: any) => void) | undefined;
  const preventDefault = jest.fn();
  const navigation = {
    navigate: jest.fn(),
    addListener: jest.fn((_event: string, listener: (event: any) => void) => {
      beforeRemoveListener = listener;
      return jest.fn();
    }),
  };
  let hardwareBackPress: (() => boolean) | undefined;
  const hardwareBackSpy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((eventName, listener) => {
    expect(eventName).toBe('hardwareBackPress');
    hardwareBackPress = listener as () => boolean;
    return { remove: jest.fn() };
  });

  try {
    const register = jest.fn((args) => args.onFinishDispatched());
    const { screen } = setup(register, jest.fn(), navigation);
    fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
    fireEvent.press(screen.getByText('Create Account'));

    expect(screen.getByText(/Finishing securely/)).toBeTruthy();
    expect(hardwareBackPress).toBeDefined();
    expect(hardwareBackPress!()).toBe(true);
    expect(beforeRemoveListener).toBeDefined();
    beforeRemoveListener!({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
  } finally {
    hardwareBackSpy.mockRestore();
  }
});

it('unlocks the prefilled username and reports authoritative registration failure', () => {
  const mutate = jest.fn((_args, options) => options.onError(new AppError('Username already exists.', 'validation', 'CONFLICT')));
  const { screen } = setup(mutate);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(screen.getByText('Username already exists.')).toBeTruthy();
  expect(screen.getByPlaceholderText('Username (min 3 chars)')).toBeTruthy();
});

it('explains that an account may exist when saving its session fails', () => {
  const mutate = jest.fn((_args, options) => options.onError(new CredentialStorageError('unavailable')));
  const { screen } = setup(mutate);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(screen.getByText(/account may have been created/)).toBeTruthy();
  expect(screen.getByText(/try signing in/)).toBeTruthy();
});

it('requires sign-in reconciliation after an uncertain finish instead of blind registration retry', () => {
  const uncertainty = new Error('Enrollment could not be confirmed. Sign in with your password to reconcile the session.');
  uncertainty.name = 'EnrollmentUncertainError';
  const register = jest.fn((_args, options) => options.onError(uncertainty));
  const { screen, navigation } = setup(register);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(screen.getByText(/Sign in with your password to reconcile/)).toBeTruthy();
  fireEvent.press(screen.getByText('Sign in to reconcile'));
  expect(navigation.navigate).toHaveBeenCalledWith('Login');
  fireEvent.press(screen.getByText('Create Account'));
  expect(register).toHaveBeenCalledTimes(1);
});

it('explains that registration may have completed when the response is lost', () => {
  const mutate = jest.fn((_args, options) => options.onError(new AxiosError('offline', 'ERR_NETWORK')));
  const { screen } = setup(mutate);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(screen.getByText(/Registration could not be confirmed/)).toBeTruthy();
  expect(screen.getByText(/try signing in before registering again/)).toBeTruthy();
});

it('sends the user to sign in when setup fails after the account was created', () => {
  const register = jest.fn((args, options) => {
    args.onAccountCreated();
    options.onError(new AppError('Too many requests', 'server', 'rate_limited'));
  });
  const { screen, navigation } = setup(register);
  fireEvent.changeText(screen.getByPlaceholderText('Password (min 15 chars)'), 'a longer password');
  fireEvent.press(screen.getByText('Create Account'));
  expect(screen.getByText(/account was created, but setup did not finish/)).toBeTruthy();
  fireEvent.press(screen.getByText('Create Account'));
  expect(register).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByText('Sign in to reconcile'));
  expect(navigation.navigate).toHaveBeenCalledWith('Login');
});
