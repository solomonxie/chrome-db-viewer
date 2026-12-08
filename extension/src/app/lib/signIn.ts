// Telling a sign-in problem apart from other connect failures, so the connection tab can say
// "your sign-in expired" and offer the fix for that auth method instead of a bare error.

import type { ConnectionConfig } from "@core/types";

export type SignInFix =
  /** Run a command in Terminal, then Retry (gcloud logins). */
  | { kind: "command"; command: string }
  /** The connect itself signs in again (a popup or Chrome's account). */
  | { kind: "sign-in" }
  /** Paste a new access token. */
  | { kind: "paste" }
  /** Chrome needs a click before dbui may read the picked credentials file again. */
  | { kind: "grant" }
  /** Only the connection's settings can fix it (key file, picked file). */
  | { kind: "edit" };

const CODES = new Set(["reauth", "expired", "needs_sign_in", "invalid_grant", "no_token", "cancelled", "UNAUTHENTICATED", "401", "authError", "dev_gcloud"]);

/** Whether a connect error means the sign-in (not the network or the database) is the problem. */
export function isSignInError(e: unknown): boolean {
  const err = e as { name?: string; code?: string; message?: string } | null;
  if (!err) return false;
  if (err.name === "AuthError") return true;
  if (err.code && CODES.has(err.code)) return true;
  return /user activation is required|invalid authentication credentials|invalid_grant|reauth|was not granted|moved or replaced on disk|token has expired/i.test(err.message ?? "");
}

export function authMethodOf(cfg: ConnectionConfig): string {
  const auth = cfg.options.auth as { method?: string } | undefined;
  return auth?.method ?? "chrome-profile";
}

/** How to fix a BigQuery sign-in problem for this connection's auth method. */
export function signInFix(cfg: ConnectionConfig, message: string): SignInFix {
  if (/user activation is required/i.test(message)) return { kind: "grant" };
  if (/was not granted|moved or replaced on disk|keeps a copy of the file/i.test(message)) return { kind: "edit" };
  switch (authMethodOf(cfg)) {
    case "adc":
      return { kind: "command", command: "gcloud auth application-default login" };
    case "dev-gcloud":
      return { kind: "command", command: "gcloud auth login" };
    case "access-token":
      return { kind: "paste" };
    case "service-account":
      return { kind: "edit" };
    default:
      return { kind: "sign-in" };
  }
}
