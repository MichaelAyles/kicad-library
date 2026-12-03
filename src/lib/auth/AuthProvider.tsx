"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AuthContext } from "./context";
import { getCurrentUser, signInUrl, signOutAndLeave } from "./session";
import type { AppUser, AuthContextValue, SignInOptions } from "./types";

/**
 * Session state for the static site. Sign-in and sign-up are full-page
 * redirects through the API worker to the hosted AuthKit pages, which handle
 * passwords, GitHub, Google and password resets.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (refresh: boolean) => {
    try {
      setUser(await getCurrentUser({ refresh }));
      setError(null);
    } catch (err) {
      setUser(null);
      setError(err instanceof Error ? err.message : "Couldn't check your session");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      error,
      isAuthenticated: !!user,
      signIn: async (opts?: SignInOptions) => {
        window.location.assign(signInUrl("sign-in", opts));
      },
      signUp: async (opts?: SignInOptions) => {
        window.location.assign(signInUrl("sign-up", opts));
      },
      // Leaves the page, so `user` isn't cleared first: pages that redirect
      // signed-out visitors to /login would race the navigation
      signOut: () => signOutAndLeave(),
      refresh: () => load(true),
    }),
    [user, isLoading, error, load],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
