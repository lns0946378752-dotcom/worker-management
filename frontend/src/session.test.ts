import assert from "node:assert/strict";
import test from "node:test";

import type { Account } from "./api";
import {
  formatRoleLabel,
  readToken,
  resolvePostWorkerNewView,
  resolveRevokedGrantNavigation,
  resolveView,
  restoreSession,
  selectStorage,
  SESSION_TOKEN_KEY,
  shouldPollGlobalListGrant,
  startGlobalGrantPolling,
  viewToHash,
  writeToken,
  type TokenStorage,
} from "./session";

const throwingStorage: TokenStorage = {
  getItem: () => null,
  setItem: () => {
    throw new Error("blocked");
  },
  removeItem: () => {
    throw new Error("blocked");
  },
};

function mapStorage(): TokenStorage {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

test("writeToken reports failure when storage is blocked and success otherwise", () => {
  assert.equal(writeToken(throwingStorage, "t"), false);
  const ok = mapStorage();
  assert.equal(writeToken(ok, "t"), true);
  assert.equal(readToken(ok), "t");
  assert.equal(writeToken(ok, null), true);
  assert.equal(readToken(ok), null);
});

test("selectStorage falls back to the next usable storage, then to non-persistent memory", () => {
  const good = mapStorage();
  assert.equal(selectStorage([() => throwingStorage, () => good]).storage, good);
  const none = selectStorage([() => throwingStorage, () => { throw new Error("denied"); }]);
  assert.equal(none.persistent, false);
});

function memoryStorage(initial: Record<string, string> = {}): TokenStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const admin: Account = { id: "a1", fullName: "Admin Test", email: "admin@example.test", role: "admin" };
const statusOf = (error: unknown) => (typeof error === "object" && error && "status" in error ? Number((error as { status: number }).status) : null);

test("reload with a valid token restores the account returned by the server", async () => {
  const storage = memoryStorage({ [SESSION_TOKEN_KEY]: "token-1" });
  let sentToken = "";
  const result = await restoreSession({
    storage,
    statusOf,
    fetchMe: async (token) => {
      sentToken = token;
      return admin;
    },
  });
  assert.equal(sentToken, "token-1");
  assert.deepEqual(result, { status: "authenticated", token: "token-1", account: admin });
  assert.equal(storage.data.get(SESSION_TOKEN_KEY), "token-1");
});

test("no stored token means anonymous and the server is never called", async () => {
  let calls = 0;
  const result = await restoreSession({ storage: memoryStorage(), statusOf, fetchMe: async () => (calls++, admin) });
  assert.deepEqual(result, { status: "anonymous", reason: "no-token" });
  assert.equal(calls, 0);
});

test("an invalid or expired token (401) is discarded and the user must sign in again", async () => {
  const storage = memoryStorage({ [SESSION_TOKEN_KEY]: "stale" });
  const result = await restoreSession({ storage, statusOf, fetchMe: async () => Promise.reject({ status: 401 }) });
  assert.deepEqual(result, { status: "anonymous", reason: "expired" });
  assert.equal(storage.data.has(SESSION_TOKEN_KEY), false);
});

test("a locked, rejected or pending account (403) is signed out on reload", async () => {
  const storage = memoryStorage({ [SESSION_TOKEN_KEY]: "token-2" });
  const result = await restoreSession({ storage, statusOf, fetchMe: async () => Promise.reject({ status: 403 }) });
  assert.deepEqual(result, { status: "anonymous", reason: "inactive" });
  assert.equal(storage.data.has(SESSION_TOKEN_KEY), false);
});

test("a role changed on the server wins over anything the browser remembers", async () => {
  const storage = memoryStorage({ [SESSION_TOKEN_KEY]: "token-3" });
  const demoted: Account = { ...admin, role: "sale" };
  const result = await restoreSession({ storage, statusOf, fetchMe: async () => demoted });
  assert.equal(result.status, "authenticated");
  if (result.status !== "authenticated") return;
  assert.equal(result.account.role, "sale");
  // The URL hash may still say #audit, but a sale account can never open an admin view.
  assert.equal(resolveView("#audit", result.account.role), "home");
  assert.equal(resolveView("#permissions", result.account.role), "home");
});

test("server or network failures keep the token and do not claim the user is signed out", async () => {
  for (const failure of [{ status: 503 }, { status: 500 }, new Error("Network Error")]) {
    const storage = memoryStorage({ [SESSION_TOKEN_KEY]: "token-4" });
    const result = await restoreSession({ storage, statusOf, fetchMe: async () => Promise.reject(failure) });
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(storage.data.get(SESSION_TOKEN_KEY), "token-4");
  }
});

test("only the opaque token is ever written; role and account data are not stored", async () => {
  const storage = memoryStorage();
  writeToken(storage, "token-5");
  await restoreSession({ storage, statusOf, fetchMe: async () => admin });
  assert.deepEqual([...storage.data.keys()], [SESSION_TOKEN_KEY]);
  assert.equal([...storage.data.values()].some((value) => /admin|role/i.test(value)), false);
});

test("an unavailable storage degrades to anonymous instead of throwing", async () => {
  const broken: TokenStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  };
  assert.equal(readToken(broken), null);
  assert.doesNotThrow(() => writeToken(broken, "x"));
  assert.deepEqual(await restoreSession({ storage: broken, statusOf, fetchMe: async () => admin }), { status: "anonymous", reason: "no-token" });
});

test("resolveView returns the saved screen only when the confirmed role may open it", () => {
  assert.equal(resolveView("#accounts", "admin"), "accounts");
  assert.equal(resolveView("#audit", "admin"), "audit");
  assert.equal(resolveView("#companies", "sale"), "home");
  assert.equal(resolveView("#companies", "admin"), "companies");
  assert.equal(resolveView("#accounts", "sale"), "home");
  assert.equal(resolveView("#accounts", null), "home");
  assert.equal(resolveView("#worker-new", "sale"), "worker-new");
  assert.equal(resolveView("#worker-new", "nvvp", false), "worker-new");
  assert.equal(resolveView("#worker-new", "nvvp", true), "worker-new");
  assert.equal(resolveView("#worker-new", "admin"), "worker-new");
  assert.equal(resolveView("#worker-new", "user"), "home");
  assert.equal(resolveView("#worker-new", null), "home");
  assert.equal(resolveView("#workers", "admin"), "workers");
  assert.equal(resolveView("#workers", "nvvp", false), "workers");
  assert.equal(resolveView("#workers", "nvvp", true), "workers");
  assert.equal(resolveView("#workers-all", "nvvp", false), "home");
  assert.equal(resolveView("#workers-all", "nvvp", true), "workers-all");
  assert.equal(resolveView("#workers-all", "sale", false), "home");
  assert.equal(resolveView("#workers-all", "admin", false), "dashboard");
  assert.equal(resolveView("#workers", "sale", false), "workers");
  assert.equal(resolveView("#workers", "sale", true), "workers");
  assert.equal(resolveView("#dashboard", "nvvp", true), "home");
  assert.equal(resolveView("#accounts", "nvvp", true), "home");
  assert.equal(resolveView("#companies", "nvvp", true), "home");
  assert.equal(resolveView("#audit", "nvvp", true), "home");
  assert.equal(resolveView("#dashboard", "sale"), "home");
  assert.equal(resolveView("#bogus", "admin"), "dashboard");
  assert.equal(resolveView("", "admin"), "dashboard");
  assert.equal(resolveView("", "nvvp"), "home");
  assert.equal(resolveView("", "sale"), "home");

  // Creating or cancelling from #worker-new navigates to #workers for Admin, Sale, and NVVP (with or without grant)
  assert.equal(resolvePostWorkerNewView("admin"), "workers");
  assert.equal(resolvePostWorkerNewView("sale"), "workers");
  assert.equal(resolvePostWorkerNewView("nvvp", false), "workers");
  assert.equal(resolvePostWorkerNewView("nvvp", true), "workers");
  assert.equal(viewToHash(resolvePostWorkerNewView("sale")), "#workers");
});

test("resolveRevokedGrantNavigation exits #workers-all cleanly to #home with notice, while keeping #workers uninterrupted", () => {
  const nvvpWithGrant: Account = {
    id: "n1",
    fullName: "NVVP A",
    email: "nvvp@example.test",
    role: "nvvp",
    hasWorkerListGrant: true,
  };
  const nvvpWithoutGrant: Account = {
    ...nvvpWithGrant,
    hasWorkerListGrant: false,
  };

  // On Danh sách tổng (#workers-all): must auto-exit to #home, show notice, and flag cache clear
  assert.deepEqual(resolveRevokedGrantNavigation("workers-all", nvvpWithGrant, nvvpWithoutGrant), {
    nextView: "home",
    notice: "Quyền xem Danh sách tổng đã bị thu hồi.",
    clearGlobalCache: true,
  });

  // On Danh sách cá nhân (#workers): stays on #workers without disruption or revocation toast
  assert.deepEqual(resolveRevokedGrantNavigation("workers", nvvpWithGrant, nvvpWithoutGrant), {
    nextView: "workers",
    notice: null,
    clearGlobalCache: true,
  });
});

test("shouldPollGlobalListGrant enables polling ONLY for granted NVVP on #workers-all, never on #workers or other roles", () => {
  const nvvpGranted: Account = { id: "n1", fullName: "NVVP", email: "n@e.test", role: "nvvp", hasWorkerListGrant: true };
  const nvvpUngranted: Account = { ...nvvpGranted, hasWorkerListGrant: false };
  const saleAcc: Account = { id: "s1", fullName: "Sale", email: "s@e.test", role: "sale" };

  assert.equal(shouldPollGlobalListGrant(nvvpGranted, "workers-all"), true);
  assert.equal(shouldPollGlobalListGrant(nvvpGranted, "workers"), false);
  assert.equal(shouldPollGlobalListGrant(nvvpGranted, "home"), false);
  assert.equal(shouldPollGlobalListGrant(nvvpGranted, "worker-new"), false);
  assert.equal(shouldPollGlobalListGrant(nvvpUngranted, "workers-all"), false);
  assert.equal(shouldPollGlobalListGrant(admin, "workers"), false);
  assert.equal(shouldPollGlobalListGrant(saleAcc, "workers"), false);
  assert.equal(shouldPollGlobalListGrant(null, "workers-all"), false);
});

test("startGlobalGrantPolling detects revoked grant automatically without user action, cleans up on stop, and ignores transient errors", async () => {
  const nvvpGranted: Account = { id: "n1", fullName: "NVVP A", email: "n@e.test", role: "nvvp", hasWorkerListGrant: true };
  const nvvpRevoked: Account = { ...nvvpGranted, hasWorkerListGrant: false };

  const scheduled: Array<{ fn: () => void; cancelled: boolean }> = [];
  let checkCount = 0;
  let currentAccount: Account = nvvpGranted;
  let currentView: "workers-all" | "home" = "workers-all";
  let lastNotice: string | null = null;
  let authFailures = 0;

  const responses: Array<() => Promise<Account>> = [
    async () => nvvpGranted,
    async () => Promise.reject({ status: 500 }),
    async () => nvvpRevoked,
  ];

  const stop = startGlobalGrantPolling({
    intervalMs: 3000,
    statusOf,
    checkAccount: async () => {
      const fn = responses[checkCount] ?? (async () => nvvpRevoked);
      checkCount += 1;
      return fn();
    },
    onFreshAccount: (fresh) => {
      const nav = resolveRevokedGrantNavigation(currentView, currentAccount, fresh);
      currentAccount = fresh;
      if (nav.nextView !== currentView) {
        currentView = nav.nextView as "workers-all" | "home";
      }
      if (nav.notice) lastNotice = nav.notice;
    },
    onAuthFailure: () => {
      authFailures += 1;
    },
    schedule: (fn) => {
      const entry = { fn, cancelled: false };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (handle) => {
      (handle as unknown as { cancelled: boolean }).cancelled = true;
    },
  });

  // Only one timer is ever queued at a time (no duplicate polling)
  assert.equal(scheduled.length, 1);

  // Tick 1: grant still active -> stays on #workers-all
  scheduled[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checkCount, 1);
  assert.equal(currentView, "workers-all");
  assert.equal(lastNotice, null);
  assert.equal(scheduled.length, 2);

  // Tick 2: transient 500 error -> does NOT log out or exit view, schedules next tick
  scheduled[1].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checkCount, 2);
  assert.equal(authFailures, 0);
  assert.equal(currentView, "workers-all");
  assert.equal(scheduled.length, 3);

  // Tick 3: Admin revoked grant -> automatically navigates to #home with notice, keeps user logged in
  scheduled[2].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checkCount, 3);
  assert.equal(authFailures, 0);
  assert.equal(currentAccount.hasWorkerListGrant, false);
  assert.equal(currentView, "home");
  assert.equal(lastNotice, "Quyền xem Danh sách tổng đã bị thu hồi.");

  // Calling cleanup (on view change / unmount) cancels pending timer immediately
  stop();
  assert.equal(scheduled.at(-1)?.cancelled, true);
});

test("formatRoleLabel displays Admin, Sale, and NVVP accurately", () => {
  assert.equal(formatRoleLabel("admin"), "Admin");
  assert.equal(formatRoleLabel("sale"), "Sale");
  assert.equal(formatRoleLabel("nvvp"), "NVVP");
  assert.equal(formatRoleLabel("user"), "Người dùng");
});
