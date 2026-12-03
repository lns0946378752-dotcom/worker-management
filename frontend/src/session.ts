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

export type AppView = "home" | "worker-new" | "dashboard" | "companies" | "accounts" | "workers" | "workers-all" | "audit";

const publicViews: AppView[] = ["home"];
const creatorViews: AppView[] = ["worker-new"];
const workerViews: AppView[] = ["workers"];
const nvvpGrantedViews: AppView[] = ["workers", "workers-all"];
const adminViews: AppView[] = ["dashboard", "companies", "accounts", "workers", "audit"];

export function viewToHash(view: AppView): string {
  return `#${view}`;
}

const accountRoleLabels: Record<Role, string> = {
  admin: "Admin",
  sale: "Sale",
  nvvp: "NVVP",
  user: "Người dùng",
};

export function formatRoleLabel(role: Role): string {
  return accountRoleLabels[role] ?? "Người dùng";
}

export function resolvePostWorkerNewView(role: Role | null, hasWorkerListGrant = false): AppView {
  return resolveView("#workers", role, hasWorkerListGrant);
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
            ? [...publicViews, ...creatorViews, ...nvvpGrantedViews]
            : [...publicViews, ...creatorViews, ...workerViews]
          : publicViews;
  if (allowed.includes(requested)) return requested;
  return role === "admin" ? "dashboard" : "home";
}

export type RevokedGrantNavigation = {
  nextView: AppView;
  notice: string | null;
  clearGlobalCache: boolean;
};

/**
 * Resolves post-403 navigation after refreshing /auth/me.
 * - If NVVP was viewing Danh sách tổng (#workers-all) and lost worker_list_grant, exit cleanly to #home with a notice.
 * - If NVVP was viewing Danh sách cá nhân (#workers), keep them on #workers without disruption.
 */
export function resolveRevokedGrantNavigation(
  currentView: AppView,
  previousAccount: Account | null,
  freshAccount: Account
): RevokedGrantNavigation {
  const lostNvvpGrant =
    previousAccount?.role === "nvvp" &&
    Boolean(previousAccount.hasWorkerListGrant) &&
    freshAccount.role === "nvvp" &&
    !freshAccount.hasWorkerListGrant;

  const nextView = resolveView(viewToHash(currentView), freshAccount.role, Boolean(freshAccount.hasWorkerListGrant));

  if (currentView === "workers-all" && (lostNvvpGrant || nextView !== "workers-all")) {
    return {
      nextView: "home",
      notice: "Quyền xem Danh sách tổng đã bị thu hồi.",
      clearGlobalCache: true,
    };
  }

  return {
    nextView,
    notice: null,
    clearGlobalCache: lostNvvpGrant,
  };
}

export const GRANT_POLL_INTERVAL_MS = 5000;

/**
 * Only poll live grant state while an NVVP with worker_list_grant is viewing Danh sách tổng (#workers-all).
 * Never polls on Danh sách cá nhân (#workers) or for Admin/Sale.
 */
export function shouldPollGlobalListGrant(account: Account | null, view: AppView): boolean {
  return account?.role === "nvvp" && Boolean(account.hasWorkerListGrant) && view === "workers-all";
}

export type GlobalGrantPollerOptions = {
  intervalMs?: number;
  checkAccount: () => Promise<Account>;
  onFreshAccount: (fresh: Account) => void;
  onAuthFailure: (status: 401 | 403) => void;
  statusOf: (error: unknown) => number | null;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (handle: ReturnType<typeof setTimeout>) => void;
};

/**
 * Polls GET /auth/me sequentially without overlapping in-flight requests.
 * Returns a cleanup function that immediately cancels the scheduled timer and ignores late responses.
 */
export function startGlobalGrantPolling(options: GlobalGrantPollerOptions): () => void {
  const intervalMs = options.intervalMs ?? GRANT_POLL_INTERVAL_MS;
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle));

  let disposed = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = () => {
    if (disposed) return;
    timer = schedule(() => {
      void runCheck();
    }, intervalMs);
  };

  const runCheck = async () => {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const fresh = await options.checkAccount();
      if (disposed) return;
      options.onFreshAccount(fresh);
    } catch (error) {
      if (disposed) return;
      const status = options.statusOf(error);
      if (status === 401 || status === 403) {
        options.onAuthFailure(status);
        return;
      }
    } finally {
      inFlight = false;
      if (!disposed) {
        scheduleNext();
      }
    }
  };

  scheduleNext();

  return () => {
    disposed = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };
}
