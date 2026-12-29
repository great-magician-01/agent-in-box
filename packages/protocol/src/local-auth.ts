// Local browser authentication session contracts.

import type { Id, IsoTimestamp } from "./common";
import type { LocalUserRole } from "./settings";

/* ------------------------------------------------------------------------- */
/* Phase 11: local browser authentication, notification center and inbox.     */
/* ------------------------------------------------------------------------- */

export type LocalAuthState = "authenticated" | "anonymous";

export interface LocalAuthUser {
  id: Id;
  displayName: string;
  role: LocalUserRole;
}

export interface LocalAuthSessionView {
  state: LocalAuthState;
  user: LocalAuthUser | null;
  csrfToken: string | null;
  expiresAt: IsoTimestamp | null;
  /** Absolute path of the local access-key file shown on the unlock screen. */
  accessKeyPath: string;
  /** Only true when the desktop shell exposes its trusted-session bridge. */
  desktopShell: boolean;
}

export interface LocalAuthLoginRequest {
  accessKey: string;
  label?: string;
}

export interface LocalAuthRotateResult {
  accessKeyPath: string;
  rotatedAt: IsoTimestamp;
  revokedSessions: number;
}
