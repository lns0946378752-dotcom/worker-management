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
};

export type WorkerListScope = { saleUserId: string } | null;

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

export function canViewWorkerList(account: AccountSnapshot, context: AccessContext = {}): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin" || account.role === "sale") return true;
  if (account.role === "nvvp") return hasActiveNvvpGrant(account, context);
  return false;
}

/**
 * Determines which worker profiles a caller may list:
 * - Admin & granted NVVP: null (all profiles)
 * - Sale: { saleUserId: account.id } (only profiles currently assigned to this Sale)
 */
export function resolveWorkerListScope(account: AccountSnapshot, context: AccessContext = {}): WorkerListScope {
  if (!canViewWorkerList(account, context)) return { saleUserId: "" };
  if (account.role === "sale") {
    return { saleUserId: (account.id ?? "").toLowerCase() };
  }
  return null;
}

/**
 * Admin and granted NVVP may edit any profile; Sale may only edit profiles currently assigned to them.
 */
export function canModifyWorker(
  account: AccountSnapshot,
  context: AccessContext = {},
  target?: WorkerRecordScope | null
): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin" || hasActiveNvvpGrant(account, context)) return true;
  if (account.role === "sale") return isAssignedSale(account, target);
  return false;
}

/**
 * Admin and granted NVVP may delete any profile; Sale can never delete.
 */
export function canDeleteWorker(account: AccountSnapshot, context: AccessContext = {}): boolean {
  if (!isActiveAccount(account)) return false;
  return account.role === "admin" || hasActiveNvvpGrant(account, context);
}

/**
 * Admin and granted NVVP may list active Sale accounts for filtering and assignment; Sale cannot.
 */
export function canListAssignableSales(account: AccountSnapshot, context: AccessContext = {}): boolean {
  if (!isActiveAccount(account)) return false;
  return account.role === "admin" || hasActiveNvvpGrant(account, context);
}

/**
 * Admin and granted NVVP may read full details of any profile; Sale may only read profiles assigned to them.
 */
export function canReadWorkerDetail(
  account: AccountSnapshot,
  context: AccessContext = {},
  target?: WorkerRecordScope | null
): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin" || hasActiveNvvpGrant(account, context)) return true;
  if (account.role === "sale") return isAssignedSale(account, target);
  return false;
}

/**
 * Admin, Sale, and granted NVVP may create worker profiles; ungranted NVVP cannot.
 */
export function canCreateWorker(account: AccountSnapshot, context: AccessContext = {}): boolean {
  if (!isActiveAccount(account)) return false;
  if (account.role === "admin" || account.role === "sale") return true;
  if (account.role === "nvvp") return hasActiveNvvpGrant(account, context);
  return false;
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
