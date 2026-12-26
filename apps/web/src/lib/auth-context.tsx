'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  hasWorkspacePermission,
  type AuthMeResponse,
  type AuthUser,
  type AuthWorkspaceSummary,
  type WorkspacePermission,
} from '@flowforge/contracts';
import { apiAuth, ApiClientError } from '@/lib/api-client';

interface AuthContextValue {
  readonly loading: boolean;
  readonly user: AuthUser | null;
  readonly workspaces: readonly AuthWorkspaceSummary[];
  readonly activeWorkspace: AuthWorkspaceSummary | null;
  readonly csrfToken: string | null;
  readonly sessionExpired: boolean;
  readonly setActiveWorkspaceId: (workspaceId: string) => void;
  readonly applySession: (session: AuthMeResponse, preferredWorkspaceId?: string) => void;
  readonly refreshSession: (preferredWorkspaceId?: string) => Promise<AuthMeResponse | null>;
  readonly logout: () => Promise<void>;
  readonly handleSessionExpired: () => void;
  readonly can: (permission: WorkspacePermission) => boolean;
}

const ACTIVE_WORKSPACE_STORAGE_KEY = 'ff_active_workspace_id';

function readStoredWorkspaceId(): string | null {
  try {
    return typeof window !== 'undefined'
      ? window.localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)
      : null;
  } catch {
    return null;
  }
}

function writeStoredWorkspaceId(workspaceId: string | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (workspaceId) {
      window.localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, workspaceId);
    } else {
      window.localStorage.removeItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors safely.
  }
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [workspaces, setWorkspaces] = useState<readonly AuthWorkspaceSummary[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState<string | null>(null);
  // CSRF token is kept strictly in React memory (never localStorage or sessionStorage).
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);

  const applySession = useCallback((session: AuthMeResponse, preferredWorkspaceId?: string) => {
    setUser(session.user);
    setWorkspaces(session.workspaces);
    setCsrfToken(session.csrfToken);
    setSessionExpired(false);

    // Always validate any locally remembered non-sensitive workspace ID against authorized memberships.
    const storedWorkspaceId = readStoredWorkspaceId();
    setActiveWorkspaceIdState((prev) => {
      if (preferredWorkspaceId && session.workspaces.some((w) => w.id === preferredWorkspaceId)) {
        writeStoredWorkspaceId(preferredWorkspaceId);
        return preferredWorkspaceId;
      }
      if (prev && session.workspaces.some((w) => w.id === prev)) {
        writeStoredWorkspaceId(prev);
        return prev;
      }
      if (storedWorkspaceId && session.workspaces.some((w) => w.id === storedWorkspaceId)) {
        return storedWorkspaceId;
      }
      const fallback = session.workspaces[0]?.id ?? null;
      writeStoredWorkspaceId(fallback);
      return fallback;
    });
  }, []);

  const clearSession = useCallback((expired = false) => {
    setUser(null);
    setWorkspaces([]);
    setCsrfToken(null);
    setActiveWorkspaceIdState(null);
    writeStoredWorkspaceId(null);
    setSessionExpired(expired);
  }, []);

  const refreshSession = useCallback(
    async (preferredWorkspaceId?: string): Promise<AuthMeResponse | null> => {
      try {
        const session = await apiAuth.me();
        applySession(session, preferredWorkspaceId);
        return session;
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 401) {
          clearSession(false);
          return null;
        }
        clearSession(false);
        return null;
      } finally {
        setLoading(false);
      }
    },
    [applySession, clearSession],
  );

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const logout = useCallback(async () => {
    try {
      if (csrfToken) {
        await apiAuth.logout(csrfToken);
      }
    } finally {
      clearSession(false);
    }
  }, [clearSession, csrfToken]);

  const handleSessionExpired = useCallback(() => {
    clearSession(true);
  }, [clearSession]);

  const setActiveWorkspaceId = useCallback(
    (workspaceId: string) => {
      if (workspaces.some((w) => w.id === workspaceId)) {
        setActiveWorkspaceIdState(workspaceId);
        writeStoredWorkspaceId(workspaceId);
      }
    },
    [workspaces],
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null,
    [workspaces, activeWorkspaceId],
  );

  const can = useCallback(
    (permission: WorkspacePermission) => {
      if (!activeWorkspace) {
        return false;
      }
      return hasWorkspacePermission(activeWorkspace.role, permission);
    },
    [activeWorkspace],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      loading,
      user,
      workspaces,
      activeWorkspace,
      csrfToken,
      sessionExpired,
      setActiveWorkspaceId,
      applySession,
      refreshSession,
      logout,
      handleSessionExpired,
      can,
    }),
    [
      loading,
      user,
      workspaces,
      activeWorkspace,
      csrfToken,
      sessionExpired,
      setActiveWorkspaceId,
      applySession,
      refreshSession,
      logout,
      handleSessionExpired,
      can,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return ctx;
}
