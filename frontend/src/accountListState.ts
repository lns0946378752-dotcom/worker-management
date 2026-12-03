import type { AdminUser, Role } from "./api";

export type AccountFilterValue = "active" | "pending" | "approved" | "rejected" | "disabled" | "deleted";

export const ACCOUNT_FILTER_OPTIONS: readonly { value: AccountFilterValue; label: string }[] = [
  { value: "active", label: "Tất cả tài khoản đang hoạt động" },
  { value: "pending", label: "Chờ duyệt" },
  { value: "approved", label: "Đã duyệt" },
  { value: "rejected", label: "Từ chối" },
  { value: "disabled", label: "Vô hiệu hóa" },
  { value: "deleted", label: "Đã xóa" },
] as const;

export const ASSIGNABLE_ROLES = ["sale", "nvvp"] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

export const APPROVAL_ROLES = ["admin", "sale", "nvvp"] as const;
export type ApprovalRole = (typeof APPROVAL_ROLES)[number];

export const NVVP_GRANT_DESCRIPTION =
  "Truy cập Danh sách tổng: xem, lọc theo người phụ trách (Sale, NVVP và Chưa phân công) và ngày tạo, tạo mới, chỉnh sửa và chuyển Sale phụ trách; không bao gồm quyền xóa hồ sơ hay chuyển NVVP phụ trách.";

export function isValidAssignableRole(role: string | undefined | null): role is AssignableRole {
  return role === "sale" || role === "nvvp";
}

export function isValidApprovalRole(role: string | undefined | null): role is ApprovalRole {
  return role === "admin" || role === "sale" || role === "nvvp";
}

export function isSelfAccount(userId: string, currentUserId: string): boolean {
  return userId.trim().toLowerCase() === currentUserId.trim().toLowerCase();
}

/**
 * Normalizes role draft for inline approval / reactivation selects.
 * Always falls back to "" when the role is not in APPROVAL_ROLES (e.g. legacy "user") so the select never renders blank.
 */
export function resolveApprovalRoleDraft(draftRole: string | undefined, currentRole: string): "" | ApprovalRole {
  if (isValidApprovalRole(draftRole)) return draftRole;
  if (isValidApprovalRole(currentRole)) return currentRole;
  return "";
}

/**
 * Normalizes role draft for the Account Edit dialog.
 * If the current role is not an assignable business role (sale/nvvp), returns "" so the select shows "Chọn vai trò".
 */
export function resolveEditableRoleDraft(currentRole: string | undefined | null): "" | AssignableRole {
  return isValidAssignableRole(currentRole) ? currentRole : "";
}

export function removeRoleDraft(drafts: Record<string, string>, userId: string): Record<string, string> {
  if (!(userId in drafts)) return drafts;
  const next = { ...drafts };
  delete next[userId];
  return next;
}

/**
 * Filters accounts strictly separating active, disabled (status='disabled' AND deleted_at IS NULL),
 * and soft-deleted (deleted_at IS NOT NULL) records.
 * Default "active" view hides both disabled and soft-deleted accounts.
 */
export function filterAccounts(
  users: readonly AdminUser[],
  options: { filter: AccountFilterValue; search: string }
): AdminUser[] {
  const needle = options.search.trim().toLowerCase();
  return users.filter((user) => {
    const deleted = Boolean(user.deletedAt);
    let matchesStatus = false;
    switch (options.filter) {
      case "active":
        matchesStatus = !deleted && user.status !== "disabled";
        break;
      case "pending":
        matchesStatus = !deleted && user.status === "pending";
        break;
      case "approved":
        matchesStatus = !deleted && user.status === "approved";
        break;
      case "rejected":
        matchesStatus = !deleted && user.status === "rejected";
        break;
      case "disabled":
        matchesStatus = !deleted && user.status === "disabled";
        break;
      case "deleted":
        matchesStatus = deleted;
        break;
    }
    if (!matchesStatus) return false;
    if (!needle) return true;
    return user.fullName.toLowerCase().includes(needle) || user.email.toLowerCase().includes(needle);
  });
}

export function resolveAccountsTableStatus(input: {
  loading: boolean;
  error?: string | null;
  itemsCount: number;
}): { kind: "loading" | "error" | "empty" | "rows"; message: string } {
  if (input.loading) {
    return { kind: "loading", message: "Đang tải danh sách tài khoản..." };
  }
  if (input.error) {
    return { kind: "error", message: input.error };
  }
  if (input.itemsCount === 0) {
    return { kind: "empty", message: "Không có tài khoản phù hợp." };
  }
  return { kind: "rows", message: "" };
}

export function shouldWarnRevokeGrantOnRoleChange(
  user: Pick<AdminUser, "role" | "hasWorkerListGrant">,
  nextRole: string
): boolean {
  return user.role === "nvvp" && nextRole === "sale";
}

export type AccountEditPlan = {
  editable: boolean;
  isAdmin: boolean;
  canSave: boolean;
  hasChanges: boolean;
  roleChanged: boolean;
  grantAction: "grant" | "revoke" | null;
  warnGrantRevoke: boolean;
};

/**
 * Computes exact mutations for saving the Account Edit dialog.
 * - Sale -> NVVP does NOT auto-grant worker_list_grant; grant is added only if Admin explicitly enables it.
 * - NVVP -> Sale warns that worker_list_grant will be revoked automatically by Backend when PATCH /role runs.
 * - Non-approved, deleted, or Admin accounts cannot have role/grant edited here.
 */
export function computeAccountEditPlan(
  user: Pick<AdminUser, "role" | "status" | "deletedAt" | "hasWorkerListGrant">,
  draft: { role: "" | Role; hasWorkerListGrant: boolean }
): AccountEditPlan {
  const editable = !user.deletedAt && user.status === "approved";
  const isAdmin = user.role === "admin";
  if (!editable || isAdmin) {
    return {
      editable,
      isAdmin,
      canSave: false,
      hasChanges: false,
      roleChanged: false,
      grantAction: null,
      warnGrantRevoke: false,
    };
  }

  const nextRole = isValidAssignableRole(draft.role) ? draft.role : "";
  const roleChanged = Boolean(nextRole) && nextRole !== user.role;
  const warnGrantRevoke = shouldWarnRevokeGrantOnRoleChange(user, nextRole);

  let grantAction: "grant" | "revoke" | null = null;
  if (nextRole === "nvvp") {
    const baselineGrant = user.role === "nvvp" ? Boolean(user.hasWorkerListGrant) : false;
    if (draft.hasWorkerListGrant !== baselineGrant) {
      grantAction = draft.hasWorkerListGrant ? "grant" : "revoke";
    }
  }

  const hasChanges = roleChanged || grantAction !== null;
  return {
    editable,
    isAdmin,
    canSave: Boolean(nextRole) && hasChanges,
    hasChanges,
    roleChanged,
    grantAction,
    warnGrantRevoke,
  };
}

