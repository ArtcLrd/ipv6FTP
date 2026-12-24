import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { SessionPage } from '../SessionPage';
import { listSessions } from '../../modules/account/api';
import { logoutEverywhere } from '../../modules/auth/api';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('../../modules/account/api', () => ({ listSessions: jest.fn() }));
jest.mock('../../modules/auth/api', () => ({ logoutEverywhere: jest.fn() }));

const list = listSessions as jest.Mock;
const current = { session_id: 's', device_id: 'd', issued_at: '2026-11-01T12:00:00Z', expires_at: '2026-12-01T12:00:00Z', current: true, revoked_at: null };
const open = () => render(<SessionPage navigation={{ goBack: jest.fn() }} />);

beforeEach(() => {
  jest.clearAllMocks();
  list.mockResolvedValue([current, { ...current, session_id: 'old', current: false, revoked_at: current.issued_at }]);
  (logoutEverywhere as jest.Mock).mockResolvedValue(undefined);
});

it('shows only this phone’s session', async () => {
  const screen = open();
  expect(await screen.findByText('This phone')).toBeTruthy();
  expect(screen.getAllByText(/^Signed in/)).toHaveLength(1);
});

it('signs out everywhere only after confirmation', async () => {
  const screen = open();
  await screen.findByText('This phone');
  fireEvent.press(screen.getByText('Sign out everywhere'));
  expect(logoutEverywhere).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('Sign out'));
  expect(logoutEverywhere).toHaveBeenCalledTimes(1);
});

it('keeps sign-out available when details fail to load, and retries', async () => {
  list.mockRejectedValueOnce(new Error('network'));
  const screen = open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load session details.');
  expect(screen.getByText('Sign out everywhere')).toBeTruthy();
  fireEvent.press(screen.getByText('Try again'));
  expect(await screen.findByText('This phone')).toBeTruthy();
});
