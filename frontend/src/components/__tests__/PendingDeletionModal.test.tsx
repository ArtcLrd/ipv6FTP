import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { PendingDeletionModal } from '../PendingDeletionModal';
import { cancelDeletion, getDeletionStatus } from '../../modules/account/api';

jest.mock('../../modules/account/api', () => ({ cancelDeletion: jest.fn(), getDeletionStatus: jest.fn() }));

const status = getDeletionStatus as jest.Mock;
const cancel = cancelDeletion as jest.Mock;
const pending = { state: 'pending_deletion', deadline: new Date(Date.now() + 86_400_000).toISOString() };
const httpError = (code: number) => ({ isAxiosError: true, response: { status: code } });

function show() {
  const onCancelled = jest.fn();
  const onClose = jest.fn();
  const view = render(<PendingDeletionModal username="alice" password="secret" onCancelled={onCancelled} onClose={onClose} />);
  return { view, onCancelled, onClose };
}

beforeEach(() => jest.resetAllMocks());

it('shows the date and cancels with the proven credentials', async () => {
  status.mockResolvedValue(pending);
  cancel.mockResolvedValue(undefined);
  const { view, onCancelled } = show();
  await waitFor(() => expect(view.getByText(/permanently deleted after/)).toBeTruthy());
  fireEvent.press(view.getByText('Cancel deletion'));
  await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
  expect(cancel).toHaveBeenCalledWith('alice', 'secret');
});

it('reads the status instead of resending when the cancel response is lost', async () => {
  status.mockResolvedValueOnce(pending).mockResolvedValueOnce({ state: 'active', deadline: null });
  cancel.mockRejectedValue(new Error('offline'));
  const { view, onCancelled } = show();
  await waitFor(() => expect(view.getByText('Cancel deletion')).toBeTruthy());
  fireEvent.press(view.getByText('Cancel deletion'));
  await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('keeps the deletion pending and explains a rate limit without extra requests', async () => {
  status.mockResolvedValue(pending);
  cancel.mockRejectedValue(httpError(429));
  const { view, onCancelled } = show();
  await waitFor(() => expect(view.getByText('Cancel deletion')).toBeTruthy());
  fireEvent.press(view.getByText('Cancel deletion'));
  await waitFor(() => expect(view.getByText(/Too many attempts/)).toBeTruthy());
  expect(status).toHaveBeenCalledTimes(1);
  expect(onCancelled).not.toHaveBeenCalled();
});

it('offers a retry when the date cannot be read', async () => {
  status.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(pending);
  const { view } = show();
  await waitFor(() => expect(view.getByText('Try again')).toBeTruthy());
  fireEvent.press(view.getByText('Try again'));
  await waitFor(() => expect(view.getByText('Cancel deletion')).toBeTruthy());
});

it('leaves eligibility to the server when the phone clock is past the deadline', async () => {
  status.mockResolvedValue({ state: 'pending_deletion', deadline: '2020-01-01T00:00:00Z' });
  cancel.mockResolvedValue(undefined);
  const { view, onCancelled } = show();
  await waitFor(() => expect(view.getByText('Cancel deletion')).toBeTruthy());
  fireEvent.press(view.getByText('Cancel deletion'));
  await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
});

it('explains a server refusal and stays pending', async () => {
  status.mockResolvedValue(pending);
  cancel.mockRejectedValue(httpError(403));
  const { view, onCancelled, onClose } = show();
  await waitFor(() => expect(view.getByText('Cancel deletion')).toBeTruthy());
  fireEvent.press(view.getByText('Cancel deletion'));
  await waitFor(() => expect(view.getByText(/window may have ended/)).toBeTruthy());
  expect(onCancelled).not.toHaveBeenCalled();
  fireEvent.press(view.getByText('Close'));
  expect(onClose).toHaveBeenCalled();
});
