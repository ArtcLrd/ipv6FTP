import { useMutation, useQuery } from '@tanstack/react-query';
import * as authApi from './api';
import { useAuthStore } from './store';

export function useAuth() {
  const { user, identityMode, hasIdentity, isAuthenticated, isLoading } = useAuthStore();
  return {
    user,
    identityMode,
    hasIdentity,
    isAuthenticated,
    isGuest: identityMode === 'guest',
    isExpiredGuest: false,
    isLoading,
  };
}

export function useLogin() {
  return useMutation({
    mutationFn: ({ username, password, signal, onFinishDispatched }: any) =>
      authApi.login(username, password, { signal, onFinishDispatched }),
  });
}

export function useUsernameAvailability() {
  return useMutation({
    mutationFn: ({ username, signal }: { username: string; signal?: AbortSignal }) =>
      authApi.checkUsernameAvailability(username, signal),
  });
}

export function useRegister() {
  return useMutation({
    mutationFn: ({ username, password, signal, onFinishDispatched, onAccountCreated }: any) =>
      authApi.register(username, password, { signal, onFinishDispatched, onAccountCreated }),
  });
}

export function useLogout() {
  return useMutation({
    mutationFn: () => authApi.logout(),
  });
}

export function useGetMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: () => authApi.getMe(),
    enabled: false, // Usually triggered manually or on app start
  });
}
