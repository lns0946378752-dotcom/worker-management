import type { Account, Role } from "./api";

export const SESSION_TOKEN_KEY = "wm.session.token";

/** Only the opaque token is stored. Role, status and permissions are always re-read from the server. */
export type TokenStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function readToken(storage: TokenStorage): string | null {
  try {
    return storage.getItem(SESSION_TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function writeToken(storage: TokenStorage, token: string | null): boolean {
  try {
    if (token) {
      storage.setItem(SESSION_TOKEN_KEY, token);
      return storage.getItem(SESSION_TOKEN_KEY) === token;
    }
    storage.removeItem(SESSION_TOKEN_KEY);
    return true;
  } catch {
    return false;
  }
}

export type ResolvedStorage = { storage: TokenStorage; persistent: boolean };

const memory = new Map<string, string>();
const memoryStorage: TokenStorage = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => void memory.set(key, value),
  removeItem: (key) => void memory.delete(key),
};

function canStore(storage: TokenStorage): boolean {
  try {
    storage.setItem("wm.probe", "1");
    const ok = storage.getItem("wm.probe") === "1";
    storage.removeItem("wm.probe");
    return ok;
  } catch {
    return false;
  }
}

/** First candidate that really stores data; otherwise memory (the session then cannot survive a reload). */
export function selectStorage(candidates: Array<() => TokenStorage>): ResolvedStorage {
  for (const candidate of candidates) {
    try {
      const storage = candidate();
      if (canStore(storage)) return { storage, persistent: true };
    } catch {
      // Accessing the storage object itself can throw when the browser blocks site data.
    }
  }
  return { storage: memoryStorage, persistent: false };
}

let resolved: ResolvedStorage | null = null;

/** Browser storage used for the session token: sessionStorage first, localStorage only if it is unusable. */
export function getTokenStorage(): ResolvedStorage {
  resolved ??= selectStorage([() => window.sessionStorage, () => window.localStorage]);
  return resolved;
}

export type RestoreResult =
  | { status: "anonymous"; reason: "no-token" | "expired" | "inactive" }
  | { status: "authenticated"; token: string; account: Account }
  | { status: "unavailable" };

export type RestoreDeps = {
  storage: TokenStorage;
  /** Calls GET /auth/me with the given token. Must reject with the HTTP status when the server answers. */
  fetchMe: (token: string) => Promise<Account>;
  statusOf: (error: unknown) => number | null;
};

/**
 * Restores a session after reload. The stored token only proves who is asking; the account, role and
 * status come from the server, so a demoted, locked or deleted user never keeps old rights.
 * Network or server failures keep the token (the user is not logged out by a temporary outage).
 */
export async function restoreSession({ storage, fetchMe, statusOf }: RestoreDeps): Promise<RestoreResult> {
  const token = readToken(storage);
  if (!token) return { status: "anonymous", reason: "no-token" };

  try {
    const account = await fetchMe(token);
    return { status: "authenticated", token, account };
  } catch (error) {
    const status = statusOf(error);
    if (status === 401 || status === 403) {
      writeToken(storage, null);
      return { status: "anonymous", reason: status === 401 ? "expired" : "inactive" };
    }
    return { status: "unavailable" };
  }
}

export type AppView = "home" | "worker-new" | "dashboard" | "companies" | "accounts" | "workers" | "audit";

const publicViews: AppView[] = ["home"];
const creatorViews: AppView[] = ["worker-new"];
const workerViews: AppView[] = ["workers"];
const adminViews: AppView[] = ["dashboard", "companies", "accounts", "workers", "audit"];

export function viewToHash(view: AppView): string {
  return `#${view}`;
}

/** The hash is only a hint: a view is used only if the server-confirmed role and permissions may open it. */
export function resolveView(hash: string, role: Role | null, hasWorkerListGrant = false): AppView {
  const requested = hash.replace(/^#/, "") as AppView;
  const allowed: AppView[] =
    role === "admin"
      ? [...publicViews, ...creatorViews, ...adminViews]
      : role === "sale"
        ? [...publicViews, ...creatorViews, ...workerViews]
        : role === "nvvp"
          ? hasWorkerListGrant
            ? [...publicViews, ...creatorViews, ...workerViews]
            : publicViews
          : publicViews;
  if (allowed.includes(requested)) return requested;
  return role === "admin" ? "dashboard" : "home";
}
