export const roles = ["admin", "sale", "nvvp"] as const;
export type BusinessRole = (typeof roles)[number];
export type AccountStatus = "pending" | "approved" | "rejected" | "disabled";

export type AccountSnapshot = {
  id?: string;
  role: string;
  status: AccountStatus;
  deletedAt?: Date | null;
};

export type AccessContext = {
  hasWorkerListGrant?: boolean;
};

export type WorkerRecordScope = {
  companyId?: string | null;
  saleUserId?: string | null;
  nvvpUserId?: string | null;
};

export type WorkerListMode = "mine" | "all";
export type WorkerListScope = { saleUserId: string } | { nvvpUserId: string } | null;

/** Everything the backend needs to authorize one request, always loaded fresh from the database. */
export type AccessState = AccountSnapshot &
  AccessContext & {
    id: string;
    email: string;
    fullName: string;
    hasWorkerListGrant: boolean;
  };

export function isBusinessRole(role: string): role is BusinessRole {
  return (roles as readonly string[]).includes(role);
}

/** Active = approved, not soft-deleted, and holding one of the four business roles (legacy "user" has none). */
export function isActiveAccount(account: AccountSnapshot): account is AccountSnapshot & { role: BusinessRole } {
  return account.status === "approved" && !account.deletedAt && isBusinessRole(account.role);
}

export type LoginDecision =
  | { outcome: "invalid" }
  | { outcome: "pending" | "rejected" | "disabled" | "no-role" }
  | { outcome: "ok" };

/** Account state is revealed only after the password matched, so unknown emails and wrong passwords look identical. */
export function decideLogin(account: AccountSnapshot | null, passwordMatches: boolean): LoginDecision {
  if (!account || !passwordMatches) return { outcome: "invalid" };
  if (account.deletedAt || account.status === "disabled") return { outcome: "disabled" };
  if (account.status === "pending") return { outcome: "pending" };
  if (account.status === "rejected") return { outcome: "rejected" };
  if (!isBusinessRole(account.role)) return { outcome: account.role === "user" ? "pending" : "no-role" };
  return { outcome: "ok" };
}

export const loginMessages: Record<Exclude<LoginDecision["outcome"], "ok">, string> = {
  invalid: "Email hoặc mật khẩu chưa chính xác.",
  pending: "Tài khoản đang chờ Admin duyệt.",
  rejected: "Đăng ký tài khoản đã bị từ chối.",
  disabled: "Tài khoản đã bị khóa hoặc xóa.",
  "no-role": "Vai trò của tài khoản không còn hợp lệ. Vui lòng liên hệ Admin để được cấp lại vai trò.",
};

export function canManageAccounts(account: AccountSnapshot): boolean {
  return isActiveAccount(account) && account.role === "admin";
}

function hasActiveNvvpGrant(account: AccountSnapshot, context: AccessContext = {}): boolean {
  return isActiveAccount(account) && account.role === "nvvp" && context.hasWorkerListGrant === true;
}

function isAssignedSale(account: AccountSnapshot, target?: WorkerRecordScope | null): boolean {
  if (!isActiveAccount(account) || account.role !== "sale") return false;
  if (!account.id || !target?.saleUserId) return false;
  return account.id.toLowerCase() === target.saleUserId.toLowerCase();
}

function isAssignedNvvp(account: AccountSnapshot, target?: WorkerRecordScope | null): boolean {
  if (!isActiveAccount(account) || account.role !== "nvvp") return false;
  if (!account.id || !target?.nvvpUserId) return false;
  return account.id.toLowerCase() === target.nvvpUserId.toLowerCase();
}

export function canViewWorkerList(
  account: AccountSnapshot,
  context: AccessContext = {},
  mode?: WorkerListMode
): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin") return true;
  if (account.role === "sale") return mode !== "all";
  if (account.role === "nvvp") {
    if (mode === "all") return hasActiveNvvpGrant(account, context);
    return true;
  }
  return false;
}

/**
 * Determines which worker profiles a caller may list:
 * - Admin: null (all profiles)
 * - Sale: { saleUserId: account.id } (only profiles currently assigned to this Sale)
 * - NVVP without grant: { nvvpUserId: account.id } (personal scope only)
 * - NVVP with grant:
 *   - mode === "mine": { nvvpUserId: account.id } (personal list)
 *   - mode === "all" or omitted: null (global list)
 */
export function resolveWorkerListScope(
  account: AccountSnapshot,
  context: AccessContext = {},
  mode?: WorkerListMode
): WorkerListScope {
  if (!canViewWorkerList(account, context, mode)) return { saleUserId: "" };
  if (account.role === "admin") return null;
  if (account.role === "sale") {
    return { saleUserId: (account.id ?? "").toLowerCase() };
  }
  if (account.role === "nvvp") {
    if (mode === "mine") {
      return { nvvpUserId: (account.id ?? "").toLowerCase() };
    }
    if (hasActiveNvvpGrant(account, context)) {
      return null;
    }
    return { nvvpUserId: (account.id ?? "").toLowerCase() };
  }
  return { saleUserId: "" };
}

/**
 * Admin and granted NVVP may edit any profile;
 * Sale may edit profiles assigned to them (sale_user_id);
 * Ungranted NVVP may edit profiles assigned to them (nvvp_user_id).
 */
export function canModifyWorker(
  account: AccountSnapshot,
  context: AccessContext = {},
  target?: WorkerRecordScope | null
): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin" || hasActiveNvvpGrant(account, context)) return true;
  if (account.role === "sale") return isAssignedSale(account, target);
  if (account.role === "nvvp") return isAssignedNvvp(account, target);
  return false;
}

/**
 * Only Admin may delete worker profiles; Sale and NVVP (with or without grant) can never delete.
 */
export function canDeleteWorker(account: AccountSnapshot): boolean {
  return isActiveAccount(account) && account.role === "admin";
}

/**
 * Only Admin and granted NVVP may list active Sale accounts for filtering and assignment;
 * Sale and ungranted NVVP cannot.
 */
export function canListAssignableSales(account: AccountSnapshot, context: AccessContext = {}): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin") return true;
  if (account.role === "nvvp") return hasActiveNvvpGrant(account, context);
  return false;
}

/**
 * Only Admin may list and assign/transfer NVVP owners.
 */
export function canManageNvvpAssignment(account: AccountSnapshot): boolean {
  return isActiveAccount(account) && account.role === "admin";
}

/**
 * Admin and granted NVVP may read full details of any profile;
 * Sale may read profiles assigned to them (sale_user_id);
 * Ungranted NVVP may read profiles assigned to them (nvvp_user_id).
 */
export function canReadWorkerDetail(
  account: AccountSnapshot,
  context: AccessContext = {},
  target?: WorkerRecordScope | null
): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin" || hasActiveNvvpGrant(account, context)) return true;
  if (account.role === "sale") return isAssignedSale(account, target);
  if (account.role === "nvvp") return isAssignedNvvp(account, target);
  return false;
}

/**
 * Admin, Sale, and any approved NVVP (with or without grant) may create worker profiles.
 */
export function canCreateWorker(account: AccountSnapshot): boolean {
  if (!isActiveAccount(account)) return false;
  return account.role === "admin" || account.role === "sale" || account.role === "nvvp";
}

/** Company ids a viewer may list; null means every company. Company scoping no longer exists. */
export function visibleCompanyIds(account: AccountSnapshot, context: AccessContext = {}): readonly string[] | null {
  if (!isActiveAccount(account)) return [];
  if (account.role === "admin" || hasActiveNvvpGrant(account, context)) return null;
  return [];
}

export type AdminChange =
  | { type: "set-role"; role: string }
  | { type: "set-status"; status: AccountStatus }
  | { type: "delete" };

/** Blocks changes that would leave the system without an active Admin, including self-lockout. */
export function guardAdminChange(input: {
  actorId: string;
  target: { id: string } & AccountSnapshot;
  change: AdminChange;
  activeAdminCount: number;
}): { allowed: true } | { allowed: false; reason: string } {
  const { actorId, target, change, activeAdminCount } = input;
  const removesAdmin =
    isActiveAccount(target) &&
    target.role === "admin" &&
    (change.type === "delete" ||
      (change.type === "set-role" && change.role !== "admin") ||
      (change.type === "set-status" && change.status !== "approved"));

  if (change.type === "set-role" && !isBusinessRole(change.role)) {
    return { allowed: false, reason: "Vai trò không hợp lệ." };
  }
  if (removesAdmin && (target.id === actorId || activeAdminCount <= 1)) {
    return { allowed: false, reason: "Không thể khóa, xóa hoặc hạ quyền Admin cuối cùng hoặc chính mình." };
  }
  return { allowed: true };
}

/** New registrations get no role and the Admin must pick one; legacy values such as "manager" fall in here too. */
export function newRegistrationDefaults() {
  return { status: "pending" as const, role: "user" as const };
}
