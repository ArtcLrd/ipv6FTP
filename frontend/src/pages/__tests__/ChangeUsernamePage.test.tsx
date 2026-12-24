import React from 'react';
import { AxiosError } from 'axios';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { ChangeUsernamePage } from '../ChangeUsernamePage';
import { changeUsername, getProfile, requestFreshAuth } from '../../modules/account/api';
import { reconcileEventSession } from '../../modules/auth/api';
import { advanceIdentityGeneration } from '../../modules/auth/generation';
import { useAuthStore } from '../../modules/auth/store';
import { clearConfirmedRename } from '../../modules/account/usernameChange';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('../../modules/account/api', () => ({ changeUsername: jest.fn(), getProfile: jest.fn(), requestFreshAuth: jest.fn() }));
jest.mock('../../modules/auth/api', () => ({ reconcileEventSession: jest.fn() }));

const reconcile = reconcileEventSession as jest.Mock;
const change = changeUsername as jest.Mock;
const signIn = (username: string, id = 'one') => useAuthStore.getState().setUser({ id, username });

function failure(status: number, code: string) {
  const config = { headers: {} } as any;
  return new AxiosError(code, 'ERR_BAD_REQUEST', config, undefined,
    { status, statusText: '', headers: {}, config, data: { error: { code, message: 'x' } } });
}

function submit(screen: ReturnType<typeof render>, name = 'New_Name ') {
  fireEvent.changeText(screen.getByPlaceholderText('New username'), name);
  fireEvent.changeText(screen.getByPlaceholderText('Password'), 'password');
  fireEvent.press(screen.getAllByText('Change username')[1]);
}

const open = () => render(<ChangeUsernamePage navigation={{ goBack: jest.fn() }} />);

beforeEach(() => {
  jest.clearAllMocks();
  clearConfirmedRename();
  signIn('old_name');
  (getProfile as jest.Mock).mockResolvedValue({ next_username_change_at: null });
  (requestFreshAuth as jest.Mock).mockResolvedValue('grant');
  change.mockResolvedValue(undefined);
  reconcile.mockImplementation(async () => signIn('new_name'));
});

it('normalizes the name, sends it once and confirms it from the snapshot', async () => {
  const screen = open();
  submit(screen);
  expect(await screen.findByText('Your username is now new_name.')).toBeTruthy();
  expect(requestFreshAuth).toHaveBeenCalledWith('password', 'username_change');
  expect(change).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith('grant', 'new_name');
  expect(screen.getByPlaceholderText('Password').props.value).toBe('');
});

it('reconciles a lost response without resending', async () => {
  change.mockRejectedValue(new Error('network'));
  const screen = open();
  submit(screen);
  expect(await screen.findByText('Your username is now new_name.')).toBeTruthy();
  expect(change).toHaveBeenCalledTimes(1);
});

it('reads once more when an older restore was still in flight', async () => {
  reconcile.mockImplementationOnce(async () => undefined);
  const screen = open();
  submit(screen);
  expect(await screen.findByText('Your username is now new_name.')).toBeTruthy();
  expect(reconcile).toHaveBeenCalledTimes(2);
});

it('succeeds when the rename event updated the identity before the response', async () => {
  change.mockImplementation(async () => { advanceIdentityGeneration(); signIn('new_name'); throw new Error('canceled'); });
  const screen = open();
  submit(screen);
  expect(await screen.findByText('Your username is now new_name.')).toBeTruthy();
  expect(reconcile).not.toHaveBeenCalled();
});

it('reports an unconfirmed change', async () => {
  change.mockRejectedValue(new Error('network'));
  reconcile.mockResolvedValue(undefined);
  const screen = open();
  submit(screen);
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be confirmed/);
});

it.each([
  [409, 'conflict', /unavailable/],
  [429, 'rate_limited', /once every 30 days/],
  [400, 'validation_failed', /different from your current one/],
  [403, 'forbidden', /password could not be verified/],
])('shows a definite %s rejection without reconciling', async (status, code, message) => {
  change.mockRejectedValue(failure(status, code));
  const screen = open();
  submit(screen);
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(reconcile).not.toHaveBeenCalled();
});

it('does not submit the current name and locks the button while busy', async () => {
  let release!: (grant: string) => void;
  (requestFreshAuth as jest.Mock).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const screen = open();
  submit(screen, 'old_name');
  expect(requestFreshAuth).not.toHaveBeenCalled();
  submit(screen);
  expect(screen.getAllByText('Change username')).toHaveLength(1); // the button now shows progress
  expect(requestFreshAuth).toHaveBeenCalledTimes(1);
  release('grant');
  await waitFor(() => expect(change).toHaveBeenCalledTimes(1));
});

it('does not rename if the identity changes during password verification', async () => {
  (requestFreshAuth as jest.Mock).mockImplementation(async () => { advanceIdentityGeneration(); signIn('someone', 'two'); return 'grant'; });
  const screen = open();
  submit(screen);
  expect(await screen.findByRole('alert')).toHaveTextContent(/was not changed/);
  expect(change).not.toHaveBeenCalled();
});

it('shows when the next change is allowed', async () => {
  (getProfile as jest.Mock).mockResolvedValue({ next_username_change_at: '2999-01-01T00:00:00Z' });
  const screen = open();
  expect(await screen.findByText(/Next change available on/)).toBeTruthy();
});

it('keeps a server-confirmed rename visible when the bootstrap read is offline, without resending', async () => {
  reconcile.mockRejectedValue(new Error('offline'));
  const first = open();
  submit(first, 'Offline_Name');
  expect(await first.findByText('Your username is now offline_name.')).toBeTruthy();
  expect(first.queryByText(/could not be confirmed/)).toBeNull();
  expect(change).toHaveBeenCalledTimes(1);
  first.unmount();
  // Reopening for the same principal still shows the outcome; another principal does not.
  const again = open();
  expect(again.getByText('Your username is now offline_name.')).toBeTruthy();
  expect(change).toHaveBeenCalledTimes(1);
  again.unmount();
  signIn('other_old', 'two');
  expect(open().queryByText('Your username is now offline_name.')).toBeNull();
});

it('shows the confirmed outcome on remount when the page unmounted while the offline response was in flight', async () => {
  let release!: (grant: string) => void;
  (requestFreshAuth as jest.Mock).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  reconcile.mockRejectedValue(new Error('offline'));
  const first = open();
  submit(first, 'Late_Name');
  first.unmount();
  const again = open();
  expect(again.queryByText('Your username is now late_name.')).toBeNull();
  release('grant');
  expect(await again.findByText('Your username is now late_name.')).toBeTruthy();
  expect(change).toHaveBeenCalledTimes(1);
});

it('shows the confirmed name instead of a stale cached snapshot, until a newer snapshot replaces it', async () => {
  reconcile.mockRejectedValue(new Error('offline'));
  const first = open();
  submit(first, 'Fresh_Name');
  await first.findByText('Your username is now fresh_name.');
  first.unmount();
  const again = open();
  expect(again.getByText('Current username: fresh_name')).toBeTruthy();
  // A newer snapshot that shows another name wins over the cached outcome.
  const { act } = require('@testing-library/react-native');
  act(() => { signIn('third_name'); });
  expect(again.getByText('Current username: third_name')).toBeTruthy();
  expect(again.queryByText(/Your username is now/)).toBeNull();
});

it('clears the confirmed outcome on logout or identity change', async () => {
  reconcile.mockRejectedValue(new Error('offline'));
  const first = open();
  submit(first, 'Gone_Name');
  await first.findByText('Your username is now gone_name.');
  first.unmount();
  useAuthStore.getState().clearAuth();
  signIn('old_name');
  const again = open();
  expect(again.queryByText(/Your username is now/)).toBeNull();
  expect(again.getByText('Current username: old_name')).toBeTruthy();
});
