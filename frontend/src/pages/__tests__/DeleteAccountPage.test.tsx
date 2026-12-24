import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { DeleteAccountPage } from '../DeleteAccountPage';
import { requestAccountDeletion } from '../../modules/account/deletion';

jest.mock('../../modules/account/deletion', () => ({ requestAccountDeletion: jest.fn() }));
jest.mock('../../components/ScreenLayout', () => ({ ScreenLayout: ({ children }: any) => children }));
jest.mock('../../components/ConfirmModal', () => {
  const { Text } = require('react-native');
  return { ConfirmModal: ({ visible, confirmLabel, onConfirm }: any) => visible ? <Text onPress={onConfirm}>{confirmLabel}</Text> : null };
});

beforeEach(() => jest.clearAllMocks());

it('requests deletion only after the password is entered and confirmed', async () => {
  (requestAccountDeletion as jest.Mock).mockResolvedValue(undefined);
  const view = render(<DeleteAccountPage navigation={{ goBack: jest.fn() }} />);
  fireEvent.press(view.getByText('Delete account'));
  expect(view.queryByText('Schedule deletion')).toBeNull();
  fireEvent.changeText(view.getByPlaceholderText('Password'), 'secret');
  fireEvent.press(view.getByText('Delete account'));
  expect(requestAccountDeletion).not.toHaveBeenCalled();
  fireEvent.press(view.getByText('Schedule deletion'));
  await waitFor(() => expect(requestAccountDeletion).toHaveBeenCalledWith('secret'));
});

it('shows a refused password', async () => {
  (requestAccountDeletion as jest.Mock).mockRejectedValue({ isAxiosError: true, response: { status: 403 } });
  const view = render(<DeleteAccountPage navigation={{ goBack: jest.fn() }} />);
  fireEvent.changeText(view.getByPlaceholderText('Password'), 'wrong');
  fireEvent.press(view.getByText('Delete account'));
  fireEvent.press(view.getByText('Schedule deletion'));
  await waitFor(() => expect(view.getByText(/password could not be verified/)).toBeTruthy());
});

it('says nothing changed when the server is not accepting deletions', async () => {
  (requestAccountDeletion as jest.Mock).mockRejectedValue({ isAxiosError: true, response: { status: 409 } });
  const view = render(<DeleteAccountPage navigation={{ goBack: jest.fn() }} />);
  fireEvent.changeText(view.getByPlaceholderText('Password'), 'secret');
  fireEvent.press(view.getByText('Delete account'));
  fireEvent.press(view.getByText('Schedule deletion'));
  await waitFor(() => expect(view.getByText(/not available right now\. Your account has not been changed/)).toBeTruthy());
});
