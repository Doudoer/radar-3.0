import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../services/apiFetch';
import { useFeedback } from '../components/FeedbackProvider';
import {
  isBrowserOnline,
  isLikelyNetworkError,
  readRememberedAuthUser,
  writeRememberedAuthUser,
} from '../services/offlineInventoryStore';

export interface AuthUser {
  id?: number;
  name?: string;
  email?: string;
  phone?: string;
  avatar_url?: string;
  role: string;
  permissions?: string[];
  theme?: string;
}

export const useAuthSession = (options: { skip?: boolean } = {}) => {
  const { skip = false } = options;
  const { toast } = useFeedback();
  const [authenticated, setAuthenticated] = useState(() => !skip && sessionStorage.getItem('radar_authenticated') === 'true');
  const [user, setUser] = useState<AuthUser | null>(() => (skip ? null : readRememberedAuthUser<AuthUser>()));
  const [checking, setChecking] = useState(!skip);

  const handleUnauthorized = useCallback(() => {
    sessionStorage.removeItem('radar_authenticated');
    writeRememberedAuthUser(null);
    setAuthenticated(false);
    setUser(null);
  }, []);

  useEffect(() => {
    window.addEventListener('radar:unauthorized', handleUnauthorized);
    return () => {
      window.removeEventListener('radar:unauthorized', handleUnauthorized);
    };
  }, [handleUnauthorized]);

  const refreshUser = useCallback(async () => {
    if (!isBrowserOnline()) {
      const cached = readRememberedAuthUser<AuthUser>();
      if (cached) {
        setUser(cached);
        setAuthenticated(true);
        return;
      }
    }
    try {
      const response = await apiFetch('/auth/me');
      if (!response.ok) throw new Error('Unauthorized');
      const payload = await response.json();
      if (payload?.user) {
        writeRememberedAuthUser(payload.user);
        setUser(payload.user);
      } else {
        handleUnauthorized();
      }
    } catch (error) {
      const cached = readRememberedAuthUser<AuthUser>();
      if (cached && isLikelyNetworkError(error)) {
        setUser(cached);
        setAuthenticated(true);
        return;
      }
      handleUnauthorized();
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    if (skip) {
      setChecking(false);
      return;
    }
    let cancelled = false;

    const restoreRememberedSession = async () => {
      const cached = readRememberedAuthUser<AuthUser>();
      if (!isBrowserOnline()) {
        if (cached && !cancelled) {
          sessionStorage.setItem('radar_authenticated', 'true');
          setUser(cached);
          setAuthenticated(true);
        }
        return;
      }
      try {
        const response = await apiFetch('/auth/me');
        if (!response.ok) {
          if (response.status === 401) writeRememberedAuthUser(null);
          return;
        }
        const payload = await response.json();
        if (payload?.user && !cancelled) {
          sessionStorage.setItem('radar_authenticated', 'true');
          writeRememberedAuthUser(payload.user);
          setUser(payload.user);
          setAuthenticated(true);
        }
      } catch (error) {
        if (cached && isLikelyNetworkError(error) && !cancelled) {
          sessionStorage.setItem('radar_authenticated', 'true');
          setUser(cached);
          setAuthenticated(true);
        }
      }
    };

    const bootstrap = async () => {
      if (authenticated) await refreshUser();
      else await restoreRememberedSession();
      if (!cancelled) setChecking(false);
    };

    void bootstrap();
    return () => { cancelled = true; };
  }, [authenticated, refreshUser, skip]);

  const login = useCallback((authenticatedUser: AuthUser) => {
    sessionStorage.setItem('radar_authenticated', 'true');
    writeRememberedAuthUser(authenticatedUser);
    setUser(authenticatedUser);
    setAuthenticated(true);
  }, []);

  const updateUser = useCallback((updated: Partial<AuthUser>) => {
    setUser((prev) => {
      const next = prev ? { ...prev, ...updated } : null;
      if (next) writeRememberedAuthUser(next);
      return next;
    });
  }, []);

  const logout = useCallback(async () => {
    try {
      const response = await apiFetch('/auth/logout', { method: 'POST' });
      if (!response.ok && response.status !== 401) throw new Error('El servidor no pudo revocar la sesion');
      handleUnauthorized();
    } catch (error) {
      toast({
        title: 'No se pudo cerrar la sesion',
        message: error instanceof Error ? error.message : 'Intenta de nuevo.',
        tone: 'error',
      });
    }
  }, [handleUnauthorized, toast]);

  return {
    authenticated,
    checking,
    user,
    role: user?.role?.toLowerCase() === 'admin'
      ? ('admin' as const)
      : user?.role?.toLowerCase() === 'vendedor_yarda'
        ? ('vendedor_yarda' as const)
        : user?.role?.toLowerCase() === 'marketing'
          ? ('marketing' as const)
          : user?.role?.toLowerCase() === 'dispatcher'
            ? ('dispatcher' as const)
            : user?.role?.toLowerCase() === 'rct'
              ? ('rct' as const)
              : ('operador' as const),
    login,
    updateUser,
    refreshUser,
    logout,
  };
};
