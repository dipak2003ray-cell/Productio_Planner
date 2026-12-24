import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { apiFetch, setUnauthorizedHandler } from '../lib/api';
import type { Role } from '../shared/constants';
import type { AccessLevel, Capability } from '../shared/rbac';

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  role: Role;
  division_scope: string[];
  employee_id: string | null;
  operator_language: 'en' | 'hi' | 'bn';
  menu_collapsed: boolean;
}

export interface SetupStatus {
  databaseConfigured: boolean;
  databaseConnected: boolean;
  hasActiveUsers: boolean;
  envAdminConfigured?: boolean;
  authenticated?: boolean;
  envAdminError?: string;
  error?: string;
}

interface AuthContextValue {
  user: UserProfile | null;
  permissions: Partial<Record<Capability, AccessLevel>>;
  setupStatus: SetupStatus | null;
  loading: boolean;
  toast: { message: string; kind: 'info' | 'error' } | null;
  showToast: (message: string, kind?: 'info' | 'error') => void;
  clearToast: () => void;
  refreshSetupStatus: () => Promise<SetupStatus>;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  canView: (cap: Capability) => boolean;
  canEdit: (cap: Capability) => boolean;
  setMenuCollapsed: (collapsed: boolean) => Promise<void>;
  setOperatorLanguage: (lang: 'en' | 'hi' | 'bn') => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [permissions, setPermissions] = useState<Partial<Record<Capability, AccessLevel>>>({});
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<{ message: string; kind: 'info' | 'error' } | null>(null);

  const showToast = useCallback((message: string, kind: 'info' | 'error' = 'info') => {
    setToast({ message, kind });
    if (kind === 'info') {
      window.setTimeout(() => {
        setToast((cur) => (cur?.message === message ? null : cur));
      }, 4000);
    }
  }, []);

  const clearToast = useCallback(() => setToast(null), []);

  const refreshSetupStatus = useCallback(async (): Promise<SetupStatus> => {
    try {
      const s = await apiFetch<SetupStatus>('/api/auth/setup-status');
      setSetupStatus(s);
      return s;
    } catch (err) {
      const fallback: SetupStatus = {
        databaseConfigured: false,
        databaseConnected: false,
        hasActiveUsers: false,
        error: err instanceof Error ? err.message : 'Unable to reach server.',
      };
      setSetupStatus(fallback);
      return fallback;
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setPermissions({});
    });

    let active = true;
    (async () => {
      const s = await refreshSetupStatus();
      if (s.databaseConfigured && s.databaseConnected && s.authenticated !== false) {
        try {
          const me = await apiFetch<{
            user: UserProfile;
            permissions: Partial<Record<Capability, AccessLevel>>;
          }>('/api/auth/me');
          if (active) {
            setUser(me.user);
            setPermissions(me.permissions);
          }
        } catch {
          // Not signed in or session expired — stay on login page
        }
      }
      if (active) setLoading(false);
    })();

    return () => {
      active = false;
    };
  }, [refreshSetupStatus]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await apiFetch<{
      user: UserProfile;
      permissions: Partial<Record<Capability, AccessLevel>>;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    setUser(res.user);
    setPermissions(res.permissions);
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    setUser(null);
    setPermissions({});
  }, []);

  const canView = useCallback(
    (cap: Capability) => {
      const lvl = permissions[cap];
      return lvl === 'V' || lvl === 'E';
    },
    [permissions],
  );

  const canEdit = useCallback(
    (cap: Capability) => permissions[cap] === 'E',
    [permissions],
  );

  const setMenuCollapsed = useCallback(
    async (collapsed: boolean) => {
      setUser((prev) => (prev ? { ...prev, menu_collapsed: collapsed } : prev));
      try {
        await apiFetch('/api/auth/me/preferences', {
          method: 'PATCH',
          body: JSON.stringify({ menu_collapsed: collapsed }),
        });
      } catch {
        // non-blocking
      }
    },
    [],
  );

  const setOperatorLanguage = useCallback(async (lang: 'en' | 'hi' | 'bn') => {
    setUser((prev) => (prev ? { ...prev, operator_language: lang } : prev));
    await apiFetch('/api/me/language', {
      method: 'PUT',
      body: JSON.stringify({ language: lang }),
    });
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        permissions,
        setupStatus,
        loading,
        toast,
        showToast,
        clearToast,
        refreshSetupStatus,
        login,
        logout,
        canView,
        canEdit,
        setMenuCollapsed,
        setOperatorLanguage,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
