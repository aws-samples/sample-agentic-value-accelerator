import { createContext, useContext, useState, useEffect, type ReactNode } from 'react';
import { userApi } from '../api/client';
import { isCognitoConfigured } from '../auth/cognitoConfigured';

interface UserInfo {
  email: string;
  role: string;
  role_level: number;
  can_deploy: boolean;
}

interface UserContextType {
  user: UserInfo | null;
  isLoading: boolean;
  switchUser: (email: string) => void;
}

/**
 * Exported so a consumer can read it WITHOUT the throwing `useUser()` wrapper.
 *
 * `components/govern/useCallerRole.ts` needs the caller's `role_level` to decide whether to
 * offer an act, and it must work in a render that has no provider (a unit test, a surface
 * mounted in isolation) by reporting the role as UNKNOWN rather than throwing. `useUser`
 * raising on a missing provider is right for the pages that cannot function without a user;
 * an affordance gate degrades instead.
 */
export const UserContext = createContext<UserContextType | undefined>(undefined);

export function UserProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const fetchUser = async () => {
    // In dev mode (no Cognito), skip token check and fetch user directly.
    //
    // `isCognitoConfigured()` RATHER THAN `!!poolId`, and the difference disabled every act
    // control in Govern. This line used to read
    // `!!(import.meta.env.VITE_COGNITO_USER_POOL_ID)`, while `auth/AuthContext.tsx` tested
    // the same variable with `.includes('_')`. `.env` sets it to `local-dev` — non-empty,
    // no underscore — so AuthContext took the dev bypass and wrote NO `auth_token`, while
    // this function decided Cognito was configured and returned early with `user = null`.
    // `/users/me` was therefore never called, `useCallerRole()` returned `roleLevel: null`,
    // and all 28 gated Govern components disabled themselves for everyone including an
    // admin. See the long note in `auth/cognitoConfigured.ts`.
    const token = localStorage.getItem('auth_token');
    const cognitoConfigured = isCognitoConfigured();
    if (!token && cognitoConfigured) {
      setUser(null);
      setIsLoading(false);
      return;
    }

    try {
      const userInfo = await userApi.getCurrentUser();
      setUser(userInfo);
    } catch (error) {
      console.error('Failed to fetch user info:', error);
      // Don't set a default user - let authentication handle it
      setUser(null);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchUser();
  }, []);

  const switchUser = (email: string) => {
    // Store the dev user email in localStorage
    localStorage.setItem('dev_user_email', email);
    // Fetch user info again with the new email
    fetchUser();
  };

  return (
    <UserContext.Provider value={{ user, isLoading, switchUser }}>
      {children}
    </UserContext.Provider>
  );
}

export function useUser() {
  const context = useContext(UserContext);
  if (context === undefined) {
    throw new Error('useUser must be used within a UserProvider');
  }
  return context;
}
