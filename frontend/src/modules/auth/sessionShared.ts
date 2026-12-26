import { useAuthStore } from './store';
import { usePromptStore } from '../prompts/store';
import axios from 'axios';
import { queryClient } from '../../app/providers';
import { useUserStore } from '../user/store';
import { logout } from './logout';

export class UnsupportedBootstrapError extends Error {}
export function isUpgradeRequired(error: unknown): boolean {
  return error instanceof UnsupportedBootstrapError || (axios.isAxiosError(error) &&
    error.response?.status === 426 && error.response.data?.error?.code === 'upgrade_required');
}

export class BootstrapBindingError extends Error {}

export function clearPrivateAccountState(): void {
  void queryClient.cancelQueries();
  queryClient.clear();
  useUserStore.setState({ currentIP: null, searchResults: [] });
  usePromptStore.getState().clearPrompts();
}

export function requireSignedOut(): void {
  if (useAuthStore.getState().sessionStatus !== 'signed_out') {
    throw new Error('Log out before signing in to another account.');
  }
}

const LOCAL_STOP_DEADLINE_MS = 5000;

export function boundedLocalStop(stop: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native shutdown could not be confirmed; retry logout.')), LOCAL_STOP_DEADLINE_MS);
    stop.then(
      () => { clearTimeout(timer); resolve(); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
