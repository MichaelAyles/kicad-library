"use client";

import { useEffect, useRef } from "react";
import { Loader } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";

/** Only same-origin paths; the worker validates this again. */
function returnToParam(): string {
  const value = new URLSearchParams(window.location.search).get("returnTo");
  return value && value.startsWith("/") && !value.startsWith("//") ? value : "/";
}

/**
 * Sends the visitor to the hosted AuthKit sign-in or sign-up page. Used by
 * /login and /signup, and by the old password-reset URLs, since AuthKit
 * handles resets itself. Signed-in visitors go on to `?returnTo` (or home).
 */
export function HostedAuthRedirect({ mode }: { mode: "sign-in" | "sign-up" }) {
  const { user, isLoading, error, signIn, signUp } = useAuth();
  const started = useRef(false);

  const start = () => {
    const returnTo = returnToParam();
    return mode === "sign-up" ? signUp({ returnTo }) : signIn({ returnTo });
  };

  useEffect(() => {
    if (isLoading || started.current) return;
    if (user) {
      window.location.replace(returnToParam());
      return;
    }
    if (error) return;
    started.current = true;
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, user, error]);

  return (
    <div className="min-h-[60vh] flex items-center justify-center px-4">
      <div className="text-center text-muted-foreground max-w-sm">
        {error ? (
          <>
            <p className="mb-4 text-destructive">{error}</p>
            <button
              type="button"
              onClick={() => void start()}
              className="px-4 py-2 bg-primary text-primary-foreground rounded-md font-medium hover:bg-primary/90 transition-colors"
            >
              Try again
            </button>
          </>
        ) : (
          <>
            <Loader className="w-8 h-8 animate-spin mx-auto mb-3" />
            <p>Redirecting to sign in...</p>
          </>
        )}
      </div>
    </div>
  );
}
