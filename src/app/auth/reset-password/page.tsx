"use client";

import { HostedAuthRedirect } from "@/lib/auth/HostedAuthRedirect";

/** The hosted AuthKit pages handle sign-in, sign-up and password resets. */
export default function ResetPasswordPage() {
  return <HostedAuthRedirect mode="sign-in" />;
}
