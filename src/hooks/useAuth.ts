"use client";

import { useContext } from "react";
import { AuthContext } from "@/lib/auth/context";
import type { AuthContextValue } from "@/lib/auth/types";

/**
 * The signed-in user and auth actions (src/lib/auth). Needs <AuthProvider>
 * (mounted in the root layout).
 */
export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) {
    throw new Error("useAuth() must be used inside <AuthProvider>");
  }
  return value;
}
