import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { AccountSetupPage } from '../AccountSetupPage';
import { acknowledgeRecoveryCodes, regenerateRecoveryCodes, requestFreshAuth } from '../../modules/account/api';
import { activateSetup, logout } from '../../modules/auth/api';
import { advanceIdentityGeneration } from '../../modules/auth/generation';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('../../modules/account/api', () => ({
  acknowledgeRecoveryCodes: jest.fn(), regenerateRecoveryCodes: jest.fn(), requestFreshAuth: jest.fn(),
}));
jest.mock('../../modules/auth/api', () => ({ activateSetup: jest.fn(), logout: jest.fn() }));
jest.mock('../../modules/auth/generation', () => {
  let generation = 1;
  return {
    currentIdentityGeneration: jest.fn(() => generation),
    assertIdentityGeneration: jest.fn((expected: number) => {
      if (expected !== generation) throw new Error('stale identity');
    }),
    advanceIdentityGeneration: jest.fn(() => ++generation),
  };
});

it('clears setup secrets and replacement codes before signing out', async () => {
  jest.clearAllMocks();
  (logout as jest.Mock).mockReturnValue(new Promise(() => undefined));
  const screen = render(<AccountSetupPage />);
  fireEvent.press(screen.getByTestId('generateRecoveryCodesLink'));
  fireEvent.changeText(screen.getByPlaceholderText('Saved recovery code'), 'SAVED-SECRET-CODE');
  fireEvent.changeText(screen.getByPlaceholderText('Password'), 'secret-password');
  fireEvent.press(screen.getByText('Sign out'));
  expect(logout).toHaveBeenCalledTimes(1);
  expect(screen.getByPlaceholderText('Saved recovery code').props.value).toBe('');
  expect(screen.getByPlaceholderText('Password').props.value).toBe('');

  const codes = Array.from({ length: 10 }, (_, i) => `replacement-code-${i}`);
  (requestFreshAuth as jest.Mock).mockResolvedValue('grant');
  (regenerateRecoveryCodes as jest.Mock).mockResolvedValue(codes);
  const codeScreen = render(<AccountSetupPage />);
  fireEvent.press(codeScreen.getByTestId('generateRecoveryCodesLink'));
  fireEvent.changeText(codeScreen.getByPlaceholderText('Password'), 'secret-password');
  fireEvent.press(codeScreen.getByText('Generate a replacement set'));
  await codeScreen.findByLabelText('Recovery codes, one per line');
  fireEvent.press(codeScreen.getByText('Sign out'));
  expect(codeScreen.queryByLabelText('Recovery codes, one per line')).toBeNull();
});

it('requires the displayed codes to be confirmed before activation', async () => {
  const codes = Array.from({ length: 10 }, (_, i) => `recovery-code-${i}`);
  (requestFreshAuth as jest.Mock).mockResolvedValue('grant');
  (regenerateRecoveryCodes as jest.Mock).mockResolvedValue(codes);
  (acknowledgeRecoveryCodes as jest.Mock).mockResolvedValue(undefined);
  (activateSetup as jest.Mock).mockResolvedValue(undefined);
  const screen = render(<AccountSetupPage />);
  fireEvent.press(screen.getByTestId('generateRecoveryCodesLink'));
  fireEvent.changeText(screen.getByPlaceholderText('Password'), 'correct password');
  fireEvent.press(screen.getByText('Generate a replacement set'));
  await screen.findByLabelText('Recovery codes, one per line');
  expect(activateSetup).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('I have saved these recovery codes'));
  fireEvent.press(screen.getByText('Finish setup'));
  await waitFor(() => expect(activateSetup).toHaveBeenCalledTimes(1));
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledWith(codes[0]);
});

it('explains first-time and post-reset setup without treating confirmation as recovery use', () => {
  const screen = render(<AccountSetupPage />);
  expect(screen.getByText(/If you just reset your password, save the new set shown during recovery/i)).toBeTruthy();
  expect(screen.getByText(/Enter one unused code from that set below to confirm setup/i)).toBeTruthy();
  expect(screen.getByText(/Any unused code from the current set is accepted; confirmation does not consume it or replace the set/i)).toBeTruthy();
  expect(screen.getByText(/If this is your first setup and no codes have been issued/i)).toBeTruthy();
  expect(screen.getByPlaceholderText('Saved recovery code').props.multiline).not.toBe(true);
});

it('acknowledges a code from the already-saved recovery set without regenerating it', async () => {
  jest.clearAllMocks();
  (acknowledgeRecoveryCodes as jest.Mock).mockResolvedValue(undefined);
  (activateSetup as jest.Mock).mockResolvedValue(undefined);
  const screen = render(<AccountSetupPage />);
  const savedCode = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA';
  fireEvent.changeText(screen.getByPlaceholderText('Saved recovery code'), savedCode);
  fireEvent.press(screen.getByText('Continue with saved code'));
  await waitFor(() => expect(activateSetup).toHaveBeenCalledTimes(1));
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledWith(savedCode);
  expect(requestFreshAuth).not.toHaveBeenCalled();
  expect(regenerateRecoveryCodes).not.toHaveBeenCalled();
});

it('does not activate when saved-code acknowledgement fails', async () => {
  jest.clearAllMocks();
  (acknowledgeRecoveryCodes as jest.Mock).mockRejectedValue(new Error('invalid code'));
  const screen = render(<AccountSetupPage />);
  fireEvent.changeText(screen.getByPlaceholderText('Saved recovery code'), 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA');
  fireEvent.press(screen.getByText('Continue with saved code'));
  await screen.findByRole('alert');
  expect(activateSetup).not.toHaveBeenCalled();
});

it('retains a saved code after an uncertain acknowledgement so the user can explicitly retry', async () => {
  jest.clearAllMocks();
  const savedCode = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA';
  (acknowledgeRecoveryCodes as jest.Mock)
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValueOnce(undefined);
  (activateSetup as jest.Mock).mockResolvedValue(undefined);
  const screen = render(<AccountSetupPage />);
  const codeInput = screen.getByPlaceholderText('Saved recovery code');
  fireEvent.changeText(codeInput, savedCode);
  fireEvent.press(screen.getByText('Continue with saved code'));

  await screen.findByRole('alert');
  expect(codeInput.props.value).toBe(savedCode);
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
  expect(activateSetup).not.toHaveBeenCalled();

  fireEvent.press(screen.getByText('Continue with saved code'));
  await waitFor(() => expect(activateSetup).toHaveBeenCalledTimes(1));
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(2);
  expect(acknowledgeRecoveryCodes).toHaveBeenNthCalledWith(2, savedCode);
});

it('does not activate when identity changes before acknowledgement responds', async () => {
  jest.clearAllMocks();
  let resolveAcknowledgement!: () => void;
  (acknowledgeRecoveryCodes as jest.Mock).mockReturnValue(new Promise<void>((resolve) => { resolveAcknowledgement = resolve; }));
  const screen = render(<AccountSetupPage />);
  fireEvent.changeText(screen.getByPlaceholderText('Saved recovery code'), 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA');
  fireEvent.press(screen.getByText('Continue with saved code'));
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);

  advanceIdentityGeneration();
  resolveAcknowledgement();
  await screen.findByRole('alert');
  expect(activateSetup).not.toHaveBeenCalled();
});

it('requires an explicit password-gated fallback and warns that it replaces the previous set', async () => {
  jest.clearAllMocks();
  const codes = Array.from({ length: 10 }, (_, i) => `replacement-code-${i}`);
  (requestFreshAuth as jest.Mock).mockResolvedValue('grant');
  (regenerateRecoveryCodes as jest.Mock).mockResolvedValue(codes);
  const screen = render(<AccountSetupPage />);
  expect(regenerateRecoveryCodes).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId('generateRecoveryCodesLink'));
  expect(screen.getByText(/Generating a new set invalidates all codes from your previous set/i)).toBeTruthy();
  fireEvent.changeText(screen.getByPlaceholderText('Password'), 'correct password');
  fireEvent.press(screen.getByText('Generate a replacement set'));
  await screen.findByLabelText('Recovery codes, one per line');
  expect(requestFreshAuth).toHaveBeenCalledWith('correct password', 'recovery_codes');
  expect(regenerateRecoveryCodes).toHaveBeenCalledWith('grant');
});

it('does not activate when acknowledgement fails', async () => {
  jest.clearAllMocks();
  const codes = Array.from({ length: 10 }, (_, i) => `recovery-code-${i}`);
  (requestFreshAuth as jest.Mock).mockResolvedValue('grant');
  (regenerateRecoveryCodes as jest.Mock).mockResolvedValue(codes);
  (acknowledgeRecoveryCodes as jest.Mock).mockRejectedValue(new Error('changed'));
  const screen = render(<AccountSetupPage />);
  fireEvent.press(screen.getByTestId('generateRecoveryCodesLink'));
  fireEvent.changeText(screen.getByPlaceholderText('Password'), 'correct password');
  fireEvent.press(screen.getByText('Generate a replacement set'));
  await screen.findByLabelText('Recovery codes, one per line');
  fireEvent.press(screen.getByText('I have saved these recovery codes'));
  fireEvent.press(screen.getByText('Finish setup'));
  await screen.findByRole('alert');
  expect(activateSetup).not.toHaveBeenCalled();
});

it('ignores duplicate saved-code submissions while acknowledgement and activation are pending', async () => {
  jest.clearAllMocks();
  let acknowledge: (() => void) | undefined;
  let activate: (() => void) | undefined;
  (acknowledgeRecoveryCodes as jest.Mock).mockReturnValue(new Promise<void>((resolve) => { acknowledge = resolve; }));
  (activateSetup as jest.Mock).mockReturnValue(new Promise<void>((resolve) => { activate = resolve; }));
  const screen = render(<AccountSetupPage />);
  fireEvent.changeText(screen.getByPlaceholderText('Saved recovery code'), 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA');
  const continueButton = screen.getByText('Continue with saved code');
  fireEvent.press(continueButton);
  fireEvent.press(continueButton);
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
  expect(activateSetup).not.toHaveBeenCalled();

  acknowledge?.();
  await waitFor(() => expect(activateSetup).toHaveBeenCalledTimes(1));
  fireEvent.press(continueButton);
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
  expect(activateSetup).toHaveBeenCalledTimes(1);
  activate?.();
  await waitFor(() => expect(screen.queryByText('Finish setup')).toBeNull());
});

it('allows retrying activation for an already-acknowledged set without acknowledging again', async () => {
  jest.clearAllMocks();
  (acknowledgeRecoveryCodes as jest.Mock).mockResolvedValue(undefined);
  (activateSetup as jest.Mock)
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValueOnce(undefined);
  const screen = render(<AccountSetupPage />);
  const savedCode = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA';
  fireEvent.changeText(screen.getByPlaceholderText('Saved recovery code'), savedCode);
  fireEvent.press(screen.getByText('Continue with saved code'));
  await screen.findByRole('alert');
  expect(screen.getByText('Finish setup')).toBeTruthy();
  expect(screen.getByText(/Finish activating your account/i)).toBeTruthy();
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
  expect(requestFreshAuth).not.toHaveBeenCalled();
  expect(regenerateRecoveryCodes).not.toHaveBeenCalled();

  fireEvent.press(screen.getByText('Finish setup'));
  await waitFor(() => expect(activateSetup).toHaveBeenCalledTimes(2));
  expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
  expect(requestFreshAuth).not.toHaveBeenCalled();
  expect(regenerateRecoveryCodes).not.toHaveBeenCalled();
});

it('explains retry requires prior account acknowledgement and retries activation without re-acknowledging', async () => {
  jest.clearAllMocks();
  (activateSetup as jest.Mock).mockResolvedValue(undefined);
  const screen = render(<AccountSetupPage />);
  expect(screen.getByText(/Retry activation only if this account has already acknowledged its recovery-code set/i)).toBeTruthy();

  fireEvent.press(screen.getByTestId('generateRecoveryCodesLink'));
  const codeInput = screen.getByPlaceholderText('Saved recovery code');
  const passwordInput = screen.getByPlaceholderText('Password');
  fireEvent.changeText(codeInput, 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZA');
  fireEvent.changeText(passwordInput, 'setup-password');
  fireEvent.press(screen.getByText('Retry activation'));

  await waitFor(() => expect(activateSetup).toHaveBeenCalledTimes(1));
  expect(acknowledgeRecoveryCodes).not.toHaveBeenCalled();
  expect(codeInput.props.value).toBe('');
  expect(passwordInput.props.value).toBe('');
});

it('shows an alert when retry activation fails', async () => {
  jest.clearAllMocks();
  (activateSetup as jest.Mock).mockRejectedValue(new Error('server requires acknowledgement'));
  const screen = render(<AccountSetupPage />);

  fireEvent.press(screen.getByText('Retry activation'));

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not complete setup. Check your connection and credentials, then try again.');
  expect(acknowledgeRecoveryCodes).not.toHaveBeenCalled();
});
