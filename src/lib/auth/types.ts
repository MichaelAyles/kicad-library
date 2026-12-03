/**
 * The signed-in user as the app sees it (from GET /api/me). `id` is the
 * profile id (profiles.id), never a WorkOS id.
 */
export interface AppUser {
  id: string;
  email: string | null;
  /** Display name, if known */
  name: string | null;
  /** The CircuitSnips username */
  username?: string | null;
  avatarUrl: string | null;
  /** From users_auth.role; only the server can set it */
  isAdmin: boolean;
}

export interface SignInOptions {
  /** Same-origin path to return to after signing in (defaults to this page) */
  returnTo?: string;
}

export interface AuthContextValue {
  user: AppUser | null;
  isLoading: boolean;
  error: string | null;
  isAuthenticated: boolean;
  /** Go to the hosted AuthKit sign-in page */
  signIn: (opts?: SignInOptions) => Promise<void>;
  /** Go to the hosted AuthKit sign-up page */
  signUp: (opts?: SignInOptions) => Promise<void>;
  signOut: () => Promise<void>;
  /** Re-read the session (e.g. after a username change) */
  refresh: () => Promise<void>;
}
