import React from 'react';
import { AxiosError } from 'axios';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { RecoveryPage } from '../RecoveryPage';
import * as api from '../../modules/account/api';

jest.mock('../../modules/account/api');
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('../../components/GridBackground', () => ({ GridBackground: ({ children }: any) => children }));
jest.mock('../../components/ScreenLayout', () => ({ ScreenLayout: ({ children }: any) => children }));

let mockPreventGuard: { prevent: boolean } = { prevent: false };
jest.mock('@react-navigation/native', () => ({
  usePreventRemove: (prevent: boolean) => { mockPreventGuard.prevent = prevent; },
}));

const mocked = api as jest.Mocked<typeof api>;
const codes = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ${String(i).padStart(2, '0')}`);

beforeEach(() => { jest.resetAllMocks(); mockPreventGuard = { prevent: false }; });

it('walks identify, prove, reset and shows codes that must be acknowledged before leaving', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockResolvedValue('grant');
  mocked.completeRecovery.mockResolvedValue(codes);
  const reset = jest.fn();
  const navigate = jest.fn();
  const screen = render(<RecoveryPage navigation={{ reset, goBack: jest.fn(), navigate }} />);

  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  expect(screen.queryByText('Use my recovery email instead')).toBeNull();
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => expect(screen.getByText('Enter a recovery code')).toBeTruthy());

  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => expect(screen.getByText('Choose a new password')).toBeTruthy());

  const pw = 'correct horse battery staple';
  fireEvent.changeText(screen.getByPlaceholderText('New password'), pw);
  fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), pw);
  await act(async () => { fireEvent.press(screen.getByText('Reset password')); });
  await waitFor(() => expect(screen.getByText('Save your recovery codes')).toBeTruthy());
  expect(screen.getByText(/After saving these codes, sign in with your new password and finish enrolling this phone/i)).toBeTruthy();
  expect(screen.getByText(/During setup, use one code from this set; you do not need to generate another set/i)).toBeTruthy();
  expect(mocked.completeRecovery).toHaveBeenCalledWith({ recovery_grant: 'grant', new_password: pw });
  const codeBlocks = screen.getAllByLabelText('Recovery codes, one per line');
  expect(codeBlocks).toHaveLength(1);
  expect(codeBlocks[0].props.children).toBe(codes.join('\n'));

  // Leaving is blocked until the user acknowledges they saved the codes.
  fireEvent.press(screen.getByText('Go to sign in'));
  expect(reset).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('I have saved these recovery codes'));
  await act(async () => { fireEvent.press(screen.getByText('Go to sign in')); });
  expect(reset).toHaveBeenCalledTimes(1);
  expect(reset).toHaveBeenCalledWith({ index: 0, routes: [{ name: 'Login' }] });
  expect(navigate).not.toHaveBeenCalled();
});

it('shows a generic error and stays on the proof step after a rejected code', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockRejectedValue(new Error('rejected'));
  const screen = render(<RecoveryPage navigation={{ goBack: jest.fn(), navigate: jest.fn() }} />);
  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => screen.getByText('Enter a recovery code'));
  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'WRONG-CODE-1');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(screen.getByText('Enter a recovery code')).toBeTruthy();
});

it('restarts after an unavailable proof response and tells the user to use another saved code', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockRejectedValue(new AxiosError('unavailable', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status: 503, statusText: '', headers: {}, config: {} as any,
    data: { error: { code: 'unavailable', message: 'Unavailable' } },
  }));
  const screen = render(<RecoveryPage navigation={{ goBack: jest.fn(), navigate: jest.fn() }} />);
  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => screen.getByText('Enter a recovery code'));
  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => expect(screen.getByText(/another unused saved code/i)).toBeTruthy());
  expect(screen.getByPlaceholderText('Username')).toBeTruthy();
  expect(mocked.proveRecovery).toHaveBeenCalledTimes(1);
});

it('renders sign-in reconciliation after an unavailable completion response', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockResolvedValue('grant-once');
  mocked.completeRecovery.mockRejectedValue(new AxiosError('unavailable', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status: 503, statusText: '', headers: {}, config: {} as any,
    data: { error: { code: 'unavailable', message: 'Unavailable' } },
  }));
  const reset = jest.fn();
  const screen = render(<RecoveryPage navigation={{ reset, goBack: jest.fn(), navigate: jest.fn() }} />);
  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => screen.getByText('Enter a recovery code'));
  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => screen.getByText('Choose a new password'));
  const password = 'correct horse battery staple';
  fireEvent.changeText(screen.getByPlaceholderText('New password'), password);
  fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), password);
  await act(async () => { fireEvent.press(screen.getByText('Reset password')); });
  expect(screen.getByText('Check your sign-in')).toBeTruthy();
  expect(screen.getByText(/If signing in with your new password fails, your old password may still work/i)).toBeTruthy();
  expect(screen.getByText(/restart recovery with another unused code/i)).toBeTruthy();
  expect(screen.queryByPlaceholderText('New password')).toBeNull();
  expect(screen.queryByPlaceholderText('Confirm password')).toBeNull();
  expect(mocked.completeRecovery).toHaveBeenCalledTimes(1);
  expect(reset).not.toHaveBeenCalled();
});

it('routes to sign-in after an uncertain reset without replaying the grant', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockResolvedValue('grant-once');
  mocked.completeRecovery.mockRejectedValue(new AxiosError('timeout', 'ECONNABORTED'));
  const reset = jest.fn();
  const navigate = jest.fn();
  const screen = render(<RecoveryPage navigation={{ reset, goBack: jest.fn(), navigate }} />);
  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => screen.getByText('Enter a recovery code'));
  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => screen.getByText('Choose a new password'));
  const password = 'correct horse battery staple';
  fireEvent.changeText(screen.getByPlaceholderText('New password'), password);
  fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), password);
  await act(async () => { fireEvent.press(screen.getByText('Reset password')); });
  expect(screen.getByText('Check your sign-in')).toBeTruthy();
  expect(screen.getByText(/If signing in with your new password fails, your old password may still work/i)).toBeTruthy();
  expect(screen.getByText(/restart recovery with another unused code/i)).toBeTruthy();
  fireEvent.press(screen.getByText('Go to sign in'));
  expect(reset).toHaveBeenCalledTimes(1);
  expect(reset).toHaveBeenCalledWith({ index: 0, routes: [{ name: 'Login' }] });
  expect(navigate).not.toHaveBeenCalled();
  expect(mocked.completeRecovery).toHaveBeenCalledTimes(1);
  expect(mocked.completeRecovery).toHaveBeenCalledWith({ recovery_grant: 'grant-once', new_password: password });
});

it('keeps Reset disabled for short or mismatched passwords', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockResolvedValue('grant');
  const screen = render(<RecoveryPage navigation={{ goBack: jest.fn(), navigate: jest.fn() }} />);
  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => screen.getByText('Enter a recovery code'));
  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => screen.getByText('Choose a new password'));
  fireEvent.changeText(screen.getByPlaceholderText('New password'), 'short');
  fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), 'short');
  fireEvent.press(screen.getByText('Reset password'));
  expect(mocked.completeRecovery).not.toHaveBeenCalled();
  fireEvent.changeText(screen.getByPlaceholderText('New password'), 'correct horse battery staple');
  fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), 'different horse battery stable');
  fireEvent.press(screen.getByText('Reset password'));
  expect(mocked.completeRecovery).not.toHaveBeenCalled();
});

async function reachReset(screen: ReturnType<typeof render>) {
  fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
  await act(async () => { fireEvent.press(screen.getByText('Continue')); });
  await waitFor(() => screen.getByText('Enter a recovery code'));
  fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
  await act(async () => { fireEvent.press(screen.getByText('Verify')); });
  await waitFor(() => screen.getByText('Choose a new password'));
  const password = 'correct horse battery staple';
  fireEvent.changeText(screen.getByPlaceholderText('New password'), password);
  fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), password);
}

it('blocks Back and Start over while the reset is pending and still delivers the replacement codes', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockResolvedValue('grant');
  let resolveReset!: (value: string[]) => void;
  mocked.completeRecovery.mockImplementation(() => new Promise((resolve) => { resolveReset = resolve; }));
  const goBack = jest.fn();
  const screen = render(<RecoveryPage navigation={{ goBack, navigate: jest.fn() }} />);
  await reachReset(screen);
  await act(async () => { fireEvent.press(screen.getByText('Reset password')); });

  expect(screen.queryByText('Start over')).toBeNull();
  expect(screen.queryByText('Back to sign in')).toBeNull();
  expect(screen.getByText(/Stay on this screen until your new recovery codes appear/)).toBeTruthy();
  expect(mockPreventGuard.prevent).toBe(true);

  await act(async () => { resolveReset(codes); });
  await waitFor(() => expect(screen.getByText('Save your recovery codes')).toBeTruthy());
  expect(screen.getAllByLabelText('Recovery codes, one per line')[0].props.children).toBe(codes.join('\n'));
  expect(mocked.completeRecovery).toHaveBeenCalledTimes(1);
});

it('gives explicit sign-in guidance after an uncertain reset and offers no Back or Start over before it', async () => {
  mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
  mocked.proveRecovery.mockResolvedValue('grant');
  let rejectReset!: (error: Error) => void;
  mocked.completeRecovery.mockImplementation(() => new Promise((_resolve, reject) => { rejectReset = reject; }));
  const screen = render(<RecoveryPage navigation={{ goBack: jest.fn(), navigate: jest.fn(), reset: jest.fn() }} />);
  await reachReset(screen);
  await act(async () => { fireEvent.press(screen.getByText('Reset password')); });
  expect(screen.queryByText('Start over')).toBeNull();
  await act(async () => { rejectReset(new AxiosError('timeout', 'ECONNABORTED')); });
  expect(screen.getByText('Check your sign-in')).toBeTruthy();
  expect(screen.getByText(/If signing in with your new password fails, your old password may still work/i)).toBeTruthy();
  expect(screen.queryByText('Back to sign in')).toBeNull();
  expect(mocked.completeRecovery).toHaveBeenCalledTimes(1);
});

describe('leaving protection', () => {
  const { BackHandler } = require('react-native');
  const pw = 'correct horse battery staple';

  function setup() {
    const remove = jest.fn();
    const navigation = {
      reset: jest.fn(), goBack: jest.fn(), navigate: jest.fn(), setOptions: jest.fn(),
      addListener: jest.fn(() => remove),
    };
    let hardware: (() => boolean) | undefined;
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation(((_: string, fn: () => boolean) => { hardware = fn; return { remove: jest.fn() }; }) as any);
    // Any removal action (back, header, reset, replace, popToTop) is blocked iff the guard is active.
    const attempt = () => mockPreventGuard.prevent;
    return { navigation, attempt, hardware: () => hardware };
  }

  async function toReset(screen: any) {
    fireEvent.changeText(screen.getByPlaceholderText('Username'), 'alice');
    await act(async () => { fireEvent.press(screen.getByText('Continue')); });
    await waitFor(() => screen.getByText('Enter a recovery code'));
    fireEvent.changeText(screen.getByPlaceholderText('Code'), 'ABCD-EFGH-IJKL');
    await act(async () => { fireEvent.press(screen.getByText('Verify')); });
    await waitFor(() => screen.getByText('Choose a new password'));
    fireEvent.changeText(screen.getByPlaceholderText('New password'), pw);
    fireEvent.changeText(screen.getByPlaceholderText('Confirm password'), pw);
  }

  it('blocks leaving while the reset is pending and on the unsaved-code screen, then releases after confirmation', async () => {
    mocked.beginRecovery.mockResolvedValue('x'.repeat(20));
    mocked.proveRecovery.mockResolvedValue('grant');
    let release!: (value: string[]) => void;
    mocked.completeRecovery.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const { navigation, attempt, hardware } = setup();
    const screen = render(<RecoveryPage navigation={navigation} />);
    await toReset(screen);
    expect(attempt()).toBe(false);

    await act(async () => { fireEvent.press(screen.getByText('Reset password')); });
    expect(navigation.setOptions).toHaveBeenCalledWith({ gestureEnabled: false, headerBackVisible: false });
    expect(hardware()?.()).toBe(true);
    expect(attempt()).toBe(true);

    await act(async () => { release(codes); });
    await waitFor(() => screen.getByText('Save your recovery codes'));
    // Protection continues across the pending-to-codes transition.
    expect(hardware()?.()).toBe(true);
    expect(attempt()).toBe(true);

    fireEvent.press(screen.getByText('I have saved these recovery codes'));
    // Confirming marks the codes saved before navigation leaves the screen.
    await act(async () => { fireEvent.press(screen.getByText('Go to sign in')); });
    expect(navigation.reset).toHaveBeenCalledTimes(1);
    expect(attempt()).toBe(false);
    expect(navigation.setOptions).toHaveBeenLastCalledWith({ gestureEnabled: true, headerBackVisible: true });
  });
});
