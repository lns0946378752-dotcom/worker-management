import { useCallback, useEffect, useRef, useState } from "react";

import {
  api,
  getErrorMessage,
  type AccountStatus,
  type AdminOverview,
  type AdminUser,
  type AssigneeOption,
  type AuditLogEntry,
  type Company,
  type PageResult,
  type Role,
  type WorkerSummary,
} from "./api";
import {
  ACCOUNT_FILTER_OPTIONS,
  APPROVAL_ROLES,
  ASSIGNABLE_ROLES,
  NVVP_GRANT_DESCRIPTION,
  computeAccountEditPlan,
  filterAccounts,
  isSelfAccount,
  isValidApprovalRole,
  removeRoleDraft,
  resolveAccountsTableStatus,
  resolveApprovalRoleDraft,
  resolveEditableRoleDraft,
  type AccountFilterValue,
  type AssignableRole,
} from "./accountListState";
import { useAssigneePopoverPosition } from "./AssigneePicker";
import { WorkerForm } from "./WorkerForm";
import { deduplicateAssigneeGroups } from "./workerValidation";
import {
  PAGE_SIZE_OPTIONS,
  applyCreatedDateModeChange,
  canFilterBySale,
  clampPageAfterLoad,
  createInitialWorkerListState,
  describeDataLoadError,
  encodeAssigneeFilter,
  formatAssigneeFilterLabel,
  formatPaginationStatus,
  formatVietnamDisplayDate,
  formatWorkerAssignee,
  getVietnamTodayDateString,
  hasActiveWorkerFilters,
  isLatestWorkerListRequest,
  resetWorkerFilters,
  resolveCreatedDateFilterMode,
  resolveWorkersTableStatus,
  serializeWorkerListQuery,
  shouldApplyDebouncedSearch,
  toWorkerListQuery,
  updateWorkerAssigneeFilter,
  updateWorkerFilter,
  updateWorkerPage,
  updateWorkerPageSize,
  type CreatedDateFilterMode,
  type WorkerListScopeMode,
  type WorkerPageSize,
} from "./workerListState";

export type AdminView = "dashboard" | "accounts" | "workers" | "workers-all" | "audit";
export type DashboardDestination = "workers" | "accounts" | "companies";
export type DashboardNavigateOptions = { createdDate?: string };

type UsersData = ReturnType<typeof useAdminUsers>;

type Props = {
  view: AdminView;
  currentUserId: string;
  currentUser?: { id: string; fullName: string; email: string };
  role?: Role;
  hasWorkerListGrant?: boolean;
  canEdit?: boolean;
  canDelete?: boolean;
  initialCreatedDate?: string;
  initialAssignees?: AssigneeOption[];
  initialAssigneeFilterOpen?: boolean;
  initialListError?: string | null;
  initialAssigneesError?: string | null;
  initialOverview?: AdminOverview | null;
  initialOverviewError?: string | null;
  initialUsers?: AdminUser[] | null;
  initialUsersError?: string | null;
  initialAccountFilter?: AccountFilterValue;
  initialEditingUserId?: string | null;
  onClearCreatedDate?: () => void;
  onNavigate?: (destination: DashboardDestination, options?: DashboardNavigateOptions) => void;
  notify: (kind: "error" | "success", message: string) => void;
};

const roleLabels: Record<Role, string> = {
  admin: "Admin",
  sale: "Sale",
  nvvp: "NVVP",
  user: "Chưa phân quyền (user cũ)",
};

/** Roles removed from the business model (e.g. a leftover "manager" row) are flagged instead of shown as valid. */
const roleLabel = (role: string) => roleLabels[role as Role] ?? `Vai trò không còn hợp lệ (${role})`;

const statusLabels: Record<AccountStatus, string> = {
  pending: "Chờ duyệt",
  approved: "Đã duyệt",
  rejected: "Từ chối",
  disabled: "Vô hiệu hóa",
};

const formatDate = (value: string | null) => (value ? new Date(value).toLocaleString("vi-VN") : "");

function useAdminUsers(
  notify: Props["notify"],
  options?: { initialUsers?: AdminUser[] | null; initialUsersError?: string | null }
) {
  const hasInitialUsers = options?.initialUsers !== undefined && options?.initialUsers !== null;
  const hasInitialError = Boolean(options?.initialUsersError);
  const [users, setUsers] = useState<AdminUser[]>(hasInitialUsers ? options.initialUsers! : []);
  const [loading, setLoading] = useState(!hasInitialUsers && !hasInitialError);
  const [loadError, setLoadError] = useState<string | null>(options?.initialUsersError ?? null);
  const requestSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);

  const reload = useCallback(async (): Promise<boolean> => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const requestId = ++requestSeqRef.current;

    setLoading(true);
    setLoadError(null);
    try {
      const response = await api.get<{ items: AdminUser[] }>("/admin/users", { signal: controller.signal });
      if (!isLatestWorkerListRequest(requestId, requestSeqRef.current, controller.signal.aborted)) return false;
      setUsers(Array.isArray(response.data?.items) ? response.data.items : []);
      setLoadError(null);
      return true;
    } catch (error) {
      const isCanceled =
        controller.signal.aborted ||
        (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ERR_CANCELED");
      if (!isLatestWorkerListRequest(requestId, requestSeqRef.current, isCanceled)) return false;
      const message = describeDataLoadError(error, "danh sách tài khoản");
      setUsers([]);
      setLoadError(message);
      notify("error", message);
      return false;
    } finally {
      if (requestSeqRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [notify]);

  useEffect(() => {
    void reload();
    return () => {
      activeControllerRef.current?.abort();
    };
  }, [reload]);

  return { users, loading, loadError, reload };
}

function AccountsManagementPage({
  currentUserId,
  notify,
  users,
  loading,
  loadError,
  reload,
  initialAccountFilter = "active",
  initialEditingUserId = null,
}: Pick<Props, "currentUserId" | "notify" | "initialAccountFilter" | "initialEditingUserId"> & UsersData) {
  const [filter, setFilter] = useState<AccountFilterValue>(initialAccountFilter);
  const [search, setSearch] = useState("");
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState(false);

  const [editingUserId, setEditingUserId] = useState<string | null>(initialEditingUserId);
  const editingUser = users.find((user) => user.id === editingUserId && !user.deletedAt) ?? null;
  const [editRoleDraft, setEditRoleDraft] = useState<"" | AssignableRole>(() =>
    resolveEditableRoleDraft(editingUser?.role)
  );
  const [editGrantDraft, setEditGrantDraft] = useState<boolean>(() =>
    editingUser?.role === "nvvp" ? Boolean(editingUser.hasWorkerListGrant) : false
  );

  useEffect(() => {
    if (!editingUser) return;
    setEditRoleDraft(resolveEditableRoleDraft(editingUser.role));
    setEditGrantDraft(editingUser.role === "nvvp" ? Boolean(editingUser.hasWorkerListGrant) : false);
  }, [editingUser]);

  useEffect(() => {
    if (!editingUser) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !busyAction) {
        setEditingUserId(null);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [editingUser, busyAction]);

  async function runAccountAction(
    action: () => Promise<unknown>,
    success: string,
    onSucceeded?: () => void
  ) {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await action();
      onSucceeded?.();
      notify("success", success);
      await reload();
    } catch (error) {
      notify("error", getErrorMessage(error));
    } finally {
      setBusyAction(false);
    }
  }

  function approveOrReactivate(user: AdminUser, isReactivate: boolean) {
    const role = resolveApprovalRoleDraft(roleDraft[user.id], user.role);
    if (!role) {
      notify("error", "Hãy chọn vai trò trước khi duyệt tài khoản.");
      return;
    }
    const successMsg = isReactivate ? "Đã kích hoạt lại tài khoản." : "Đã duyệt tài khoản.";
    void runAccountAction(
      () => api.patch(`/admin/users/${user.id}/status`, { status: "approved", role }),
      successMsg,
      () => setRoleDraft((current) => removeRoleDraft(current, user.id))
    );
  }

  function rejectAccount(user: AdminUser) {
    if (!window.confirm(`Từ chối đăng ký tài khoản ${user.email}?`)) return;
    void runAccountAction(
      () => api.patch(`/admin/users/${user.id}/status`, { status: "rejected" }),
      "Đã từ chối tài khoản.",
      () => setRoleDraft((current) => removeRoleDraft(current, user.id))
    );
  }

  function disableAccount(user: AdminUser) {
    const grantNote =
      user.role === "nvvp" && user.hasWorkerListGrant
        ? " Quyền xem Danh sách tổng của tài khoản này cũng sẽ bị thu hồi."
        : "";
    if (!window.confirm(`Vô hiệu hóa tài khoản ${user.email}? Tài khoản sẽ không thể đăng nhập cho đến khi được kích hoạt lại.${grantNote}`)) {
      return;
    }
    void runAccountAction(
      () => api.patch(`/admin/users/${user.id}/status`, { status: "disabled" }),
      "Đã vô hiệu hóa tài khoản."
    );
  }

  function removeAccount(user: AdminUser) {
    if (!window.confirm(`Xóa tài khoản ${user.email}? Lịch sử và dữ liệu liên quan vẫn được giữ lại.`)) return;
    void runAccountAction(
      () => api.delete(`/admin/users/${user.id}`),
      "Đã xóa tài khoản.",
      () => setRoleDraft((current) => removeRoleDraft(current, user.id))
    );
  }

  function openEditDialog(user: AdminUser) {
    if (busyAction) return;
    setEditingUserId(user.id);
    setEditRoleDraft(resolveEditableRoleDraft(user.role));
    setEditGrantDraft(user.role === "nvvp" ? Boolean(user.hasWorkerListGrant) : false);
  }

  function closeEditDialog() {
    if (busyAction) return;
    setEditingUserId(null);
  }

  const editPlan = editingUser
    ? computeAccountEditPlan(editingUser, { role: editRoleDraft, hasWorkerListGrant: editGrantDraft })
    : null;

  async function saveEditDialog() {
    if (!editingUser || !editPlan || !editPlan.canSave || busyAction) return;
    setBusyAction(true);
    try {
      if (editPlan.roleChanged && editRoleDraft) {
        await api.patch(`/admin/users/${editingUser.id}/role`, { role: editRoleDraft });
      }
      if (editPlan.grantAction === "grant") {
        await api.put(`/admin/users/${editingUser.id}/worker-list-grant`);
      } else if (editPlan.grantAction === "revoke") {
        await api.delete(`/admin/users/${editingUser.id}/worker-list-grant`);
      }
      setEditingUserId(null);
      notify("success", "Đã cập nhật phân quyền tài khoản.");
      await reload();
    } catch (error) {
      notify("error", getErrorMessage(error));
      await reload();
    } finally {
      setBusyAction(false);
    }
  }

  const visible = filterAccounts(users, { filter, search });
  const tableStatus = resolveAccountsTableStatus({
    loading,
    error: loadError,
    itemsCount: visible.length,
  });

  return (
    <section className="content">
      <div className="section-heading">
        <div>
          <h2>Quản lý tài khoản & phân quyền</h2>
          <p>Duyệt đăng ký, quản lý trạng thái tài khoản, đổi vai trò và cấp/thu hồi quyền xem Danh sách tổng cho NVVP.</p>
        </div>
      </div>

      <div className="filter-bar" role="search" aria-label="Bộ lọc quản lý tài khoản">
        <input
          type="search"
          aria-label="Tìm tài khoản theo tên hoặc email"
          placeholder="Tìm theo tên hoặc email..."
          maxLength={120}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <select
          aria-label="Lọc theo trạng thái"
          value={filter}
          onChange={(event) => setFilter(event.target.value as AccountFilterValue)}
        >
          {ACCOUNT_FILTER_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>

      <div className="table-wrap">
        <table className="accounts-table">
          <thead>
            <tr>
              <th>Tài khoản</th>
              <th>Vai trò</th>
              <th>Trạng thái</th>
              <th>Ngày đăng ký</th>
              <th>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {tableStatus.kind === "rows" &&
              visible.map((user) => {
                const isSelf = isSelfAccount(user.id, currentUserId);
                const deleted = Boolean(user.deletedAt);
                const hasActions = !deleted && !isSelf;
                const approvalDraft = resolveApprovalRoleDraft(roleDraft[user.id], user.role);
                const canDirectReactivate = user.status === "disabled" && isValidApprovalRole(user.role);
                return (
                  <tr key={user.id} data-account-id={user.id}>
                    <td className="accounts-col-user" data-label="Tài khoản">
                      {user.fullName}
                      <small>{user.email}</small>
                    </td>
                    <td className="accounts-col-role" data-label="Vai trò">
                      {roleLabel(user.role)}
                      {!deleted && user.role === "nvvp" && user.hasWorkerListGrant && (
                        <small className="account-grant-tag">Danh sách tổng</small>
                      )}
                    </td>
                    <td className="accounts-col-status" data-label="Trạng thái">
                      {deleted ? "Đã xóa" : statusLabels[user.status]}
                    </td>
                    <td className="accounts-col-date" data-label="Ngày đăng ký">
                      {formatDate(user.createdAt)}
                    </td>
                    <td className="accounts-col-actions" data-label="Thao tác">
                      {hasActions ? (
                        <div className="admin-actions">
                          {user.status === "pending" && (
                            <>
                              <select
                                aria-label={`Vai trò khi duyệt ${user.email}`}
                                disabled={busyAction}
                                value={approvalDraft}
                                onChange={(event) => setRoleDraft({ ...roleDraft, [user.id]: event.target.value })}
                              >
                                <option value="">Chọn vai trò</option>
                                {APPROVAL_ROLES.map((role) => (
                                  <option key={role} value={role}>{roleLabels[role]}</option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="button button-primary"
                                disabled={busyAction}
                                onClick={() => approveOrReactivate(user, false)}
                              >
                                Duyệt
                              </button>
                              <button
                                type="button"
                                className="button button-quiet"
                                disabled={busyAction}
                                onClick={() => rejectAccount(user)}
                              >
                                Từ chối
                              </button>
                            </>
                          )}
                          {user.status === "rejected" && (
                            <>
                              <select
                                aria-label={`Vai trò khi duyệt ${user.email}`}
                                disabled={busyAction}
                                value={approvalDraft}
                                onChange={(event) => setRoleDraft({ ...roleDraft, [user.id]: event.target.value })}
                              >
                                <option value="">Chọn vai trò</option>
                                {APPROVAL_ROLES.map((role) => (
                                  <option key={role} value={role}>{roleLabels[role]}</option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="button button-primary"
                                disabled={busyAction}
                                onClick={() => approveOrReactivate(user, false)}
                              >
                                Duyệt
                              </button>
                            </>
                          )}
                          {user.status === "disabled" && (
                            <>
                              {!canDirectReactivate && (
                                <select
                                  aria-label={`Vai trò khi kích hoạt ${user.email}`}
                                  disabled={busyAction}
                                  value={approvalDraft}
                                  onChange={(event) => setRoleDraft({ ...roleDraft, [user.id]: event.target.value })}
                                >
                                  <option value="">Chọn vai trò</option>
                                  {APPROVAL_ROLES.map((role) => (
                                    <option key={role} value={role}>{roleLabels[role]}</option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                className="button button-primary"
                                disabled={busyAction}
                                onClick={() => approveOrReactivate(user, true)}
                              >
                                Kích hoạt lại
                              </button>
                            </>
                          )}
                          {user.status === "approved" && (
                            <>
                              <button
                                type="button"
                                className="button button-quiet"
                                disabled={busyAction}
                                onClick={() => openEditDialog(user)}
                              >
                                Chỉnh sửa
                              </button>
                              <button
                                type="button"
                                className="button button-quiet"
                                disabled={busyAction}
                                onClick={() => disableAccount(user)}
                              >
                                Vô hiệu hóa
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="button button-danger"
                            disabled={busyAction}
                            onClick={() => removeAccount(user)}
                          >
                            Xóa
                          </button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
        {tableStatus.kind === "error" && (
          <div className="empty-state empty-state-error" role="alert">{tableStatus.message}</div>
        )}
        {(tableStatus.kind === "loading" || tableStatus.kind === "empty") && (
          <div className="empty-state" role="status">{tableStatus.message}</div>
        )}
      </div>

      {editingUser && editPlan && (
        <div
          className="account-edit-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Chỉnh sửa tài khoản và phân quyền"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeEditDialog();
          }}
        >
          <div className="account-edit-dialog">
            <div className="account-edit-dialog-header">
              <div>
                <h3>Chỉnh sửa tài khoản</h3>
                <p className="account-edit-identity">
                  <strong>{editingUser.fullName}</strong> · {editingUser.email}
                </p>
              </div>
              <button
                type="button"
                className="button button-quiet account-edit-close-btn"
                aria-label="Đóng hộp thoại"
                disabled={busyAction}
                onClick={closeEditDialog}
              >
                ×
              </button>
            </div>

            <div className="account-edit-dialog-body">
              <p className="account-edit-meta">
                Vai trò hiện tại: <strong>{roleLabel(editingUser.role)}</strong> · Trạng thái:{" "}
                <strong>{statusLabels[editingUser.status]}</strong>
              </p>

              {!editPlan.editable && (
                <div className="account-edit-warning" role="alert">
                  Tài khoản chưa được duyệt nên chưa thể phân quyền.
                </div>
              )}

              {editPlan.isAdmin ? (
                <p className="account-edit-meta">Tài khoản Admin không được chỉnh vai trò tại đây.</p>
              ) : (
                <>
                  <label className="field">
                    <span>Vai trò</span>
                    <select
                      aria-label="Vai trò tài khoản"
                      disabled={!editPlan.editable || busyAction}
                      value={editRoleDraft}
                      onChange={(event) => {
                        const nextRole = event.target.value as "" | AssignableRole;
                        setEditRoleDraft(nextRole);
                        if (nextRole === "nvvp") {
                          // Never auto-grant worker_list_grant when changing Sale -> NVVP
                          setEditGrantDraft(editingUser.role === "nvvp" ? Boolean(editingUser.hasWorkerListGrant) : false);
                        } else {
                          setEditGrantDraft(false);
                        }
                      }}
                    >
                      <option value="">Chọn vai trò</option>
                      {ASSIGNABLE_ROLES.map((role) => (
                        <option key={role} value={role}>{roleLabels[role]}</option>
                      ))}
                    </select>
                  </label>

                  {editPlan.warnGrantRevoke && (
                    <div className="account-edit-warning" role="alert">
                      Cảnh báo: Đổi vai trò từ NVVP sang Sale sẽ tự động thu hồi quyền xem Danh sách tổng
                      {editingUser.hasWorkerListGrant ? " đang được cấp cho tài khoản này" : " (nếu có)"}. Các hồ sơ công
                      nhân hiện tại không tự động chuyển người phụ trách.
                    </div>
                  )}

                  {editRoleDraft === "nvvp" && (
                    <div className="account-edit-permission-box">
                      <h4>Quyền bổ sung (chỉ dành cho NVVP)</h4>
                      <label className="account-edit-checkbox">
                        <input
                          type="checkbox"
                          disabled={!editPlan.editable || busyAction}
                          checked={editGrantDraft}
                          onChange={(event) => setEditGrantDraft(event.target.checked)}
                        />
                        <span>Quyền xem Danh sách tổng</span>
                      </label>
                      <p className="account-edit-permission-desc">{NVVP_GRANT_DESCRIPTION}</p>
                    </div>
                  )}

                  {editRoleDraft === "sale" && (
                    <p className="account-edit-meta">
                      Vai trò Sale chỉ xem và chỉnh sửa các hồ sơ công nhân do mình phụ trách (không có quyền Danh sách tổng).
                    </p>
                  )}
                </>
              )}
            </div>

            <div className="account-edit-dialog-footer">
              <button
                type="button"
                className="button button-quiet"
                disabled={busyAction}
                onClick={closeEditDialog}
              >
                Hủy
              </button>
              <button
                type="button"
                className="button button-primary"
                disabled={!editPlan.canSave || busyAction}
                onClick={() => void saveEditDialog()}
              >
                {busyAction ? "Đang lưu..." : "Lưu"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function AssigneeFilterDropdown({
  value,
  assignees,
  loading,
  error,
  defaultOpen = false,
  onChange,
}: {
  value: string;
  assignees: AssigneeOption[];
  loading: boolean;
  error: string | null;
  defaultOpen?: boolean;
  onChange: (nextValue: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverStyle = useAssigneePopoverPosition(open, containerRef, "right");
  const deduped = deduplicateAssigneeGroups(
    assignees.filter((item) => item.role === "sale"),
    assignees.filter((item) => item.role === "nvvp")
  );
  const selectedLabel = formatAssigneeFilterLabel(value, assignees);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  function choose(nextValue: string) {
    onChange(nextValue);
    setOpen(false);
  }

  return (
    <div className="assignee-picker assignee-filter-picker" ref={containerRef}>
      <button
        type="button"
        className="assignee-trigger"
        role="combobox"
        aria-label="Lọc theo người phụ trách"
        aria-expanded={open}
        aria-haspopup="listbox"
        data-assignee-filter-value={value}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="assignee-trigger-text">
          {loading && !value ? "Đang tải người phụ trách..." : selectedLabel}
        </span>
        <span className="assignee-trigger-caret" aria-hidden="true">▾</span>
      </button>

      {error && !open && (
        <small className="field-error assignee-filter-inline-error" role="alert">
          {error}
        </small>
      )}

      {open && (
        <div
          className="assignee-popover"
          role="listbox"
          aria-label="Danh sách lọc người phụ trách"
          style={popoverStyle}
        >
          <div className="assignee-filter-top-options">
            <button
              type="button"
              role="option"
              aria-selected={value === ""}
              data-assignee-filter-key=""
              className={
                value === ""
                  ? "assignee-option assignee-option-unassigned selected"
                  : "assignee-option assignee-option-unassigned"
              }
              onClick={() => choose("")}
            >
              <span>Tất cả</span>
            </button>
            <button
              type="button"
              role="option"
              aria-selected={value === "unassigned"}
              data-assignee-filter-key="unassigned"
              className={
                value === "unassigned"
                  ? "assignee-option assignee-option-unassigned selected"
                  : "assignee-option assignee-option-unassigned"
              }
              onClick={() => choose("unassigned")}
            >
              <span>Chưa phân công</span>
            </button>
          </div>

          {error ? (
            <div className="assignee-filter-error" role="alert">
              {error}
            </div>
          ) : loading && deduped.sales.length === 0 && deduped.nvvps.length === 0 ? (
            <div className="assignee-column-empty" role="status">
              Đang tải danh sách người phụ trách...
            </div>
          ) : (
            <div className="assignee-columns">
              <div className="assignee-column" role="group" aria-label="SALE">
                <div className="assignee-column-header">SALE</div>
                {deduped.sales.length === 0 ? (
                  <div className="assignee-column-empty">Chưa có tài khoản Sale hợp lệ</div>
                ) : (
                  deduped.sales.map((sale) => {
                    const key = `sale:${sale.id}`;
                    const isSelected = value === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-assignee-filter-key={key}
                        className={isSelected ? "assignee-option selected" : "assignee-option"}
                        onClick={() => choose(key)}
                      >
                        <span className="assignee-option-name">{sale.fullName}</span>
                        <small className="assignee-option-email">{sale.email}</small>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="assignee-column" role="group" aria-label="NVVP">
                <div className="assignee-column-header">NVVP</div>
                {deduped.nvvps.length === 0 ? (
                  <div className="assignee-column-empty">Chưa có tài khoản NVVP hợp lệ</div>
                ) : (
                  deduped.nvvps.map((nvvp) => {
                    const key = `nvvp:${nvvp.id}`;
                    const isSelected = value === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-assignee-filter-key={key}
                        className={isSelected ? "assignee-option selected" : "assignee-option"}
                        onClick={() => choose(key)}
                      >
                        <span className="assignee-option-name">{nvvp.fullName}</span>
                        <small className="assignee-option-email">{nvvp.email}</small>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function WorkersAdminPage({
  currentUser,
  role = "admin",
  hasWorkerListGrant = true,
  scopeMode,
  canEdit = true,
  canDelete = true,
  initialCreatedDate = "",
  initialAssignees,
  initialAssigneeFilterOpen = false,
  initialListError = null,
  initialAssigneesError = null,
  onClearCreatedDate,
  notify,
}: Pick<
  Props,
  | "currentUser"
  | "role"
  | "hasWorkerListGrant"
  | "canEdit"
  | "canDelete"
  | "initialCreatedDate"
  | "initialAssignees"
  | "initialAssigneeFilterOpen"
  | "initialListError"
  | "initialAssigneesError"
  | "onClearCreatedDate"
  | "notify"
> & {
  scopeMode?: WorkerListScopeMode;
}) {
  const effectiveScopeMode: WorkerListScopeMode = scopeMode ?? (role === "admin" ? "all" : "mine");
  const isRevokedGlobalView = role === "nvvp" && effectiveScopeMode === "all" && !hasWorkerListGrant;
  const showSaleFilter = canFilterBySale(role, hasWorkerListGrant, effectiveScopeMode);
  const effectiveCanDelete = role === "admin" && canDelete;
  const [listState, setListState] = useState(() =>
    createInitialWorkerListState(initialCreatedDate ? { createdDate: initialCreatedDate } : undefined)
  );
  const [createdDateMode, setCreatedDateMode] = useState<CreatedDateFilterMode>(() =>
    resolveCreatedDateFilterMode(initialCreatedDate)
  );
  const [searchInput, setSearchInput] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [assignees, setAssignees] = useState<AssigneeOption[]>(initialAssignees ?? []);
  const [assigneesLoading, setAssigneesLoading] = useState(
    Boolean(showSaleFilter && !initialAssignees && !initialAssigneesError)
  );
  const [assigneesError, setAssigneesError] = useState<string | null>(initialAssigneesError);
  const [data, setData] = useState<PageResult<WorkerSummary> | null>(null);
  const [loading, setLoading] = useState(!initialListError);
  const [listError, setListError] = useState<string | null>(initialListError);
  const [editor, setEditor] = useState<{ id?: string } | null>(null);
  const requestSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);

  const effectiveQuery = toWorkerListQuery(listState, role, hasWorkerListGrant, effectiveScopeMode);
  const queryKey = serializeWorkerListQuery(effectiveQuery);
  const latestQueryRef = useRef(effectiveQuery);
  latestQueryRef.current = effectiveQuery;

  useEffect(() => {
    if (isRevokedGlobalView) {
      activeControllerRef.current?.abort();
      setData(null);
      setListError(null);
      setAssignees([]);
      setAssigneesError(null);
      setAssigneesLoading(false);
      setEditor(null);
    }
  }, [isRevokedGlobalView]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const isCanceled = (error: unknown) =>
      controller.signal.aborted ||
      (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ERR_CANCELED");

    api
      .get<PageResult<Company>>("/companies", {
        params: { page: 1, pageSize: 100, sort: "name:asc" },
        signal: controller.signal,
      })
      .then((response) => {
        if (active) setCompanies(response.data.items);
      })
      .catch((error: unknown) => {
        if (active && !isCanceled(error)) notify("error", getErrorMessage(error));
      });

    if (showSaleFilter) {
      setAssigneesLoading(true);
      setAssigneesError(null);
      api
        .get<{ items: AssigneeOption[] }>("/workers/assignees", { signal: controller.signal })
        .then((response) => {
          if (!active) return;
          setAssignees(Array.isArray(response.data?.items) ? response.data.items : []);
          setAssigneesError(null);
        })
        .catch((error: unknown) => {
          if (!active || isCanceled(error)) return;
          const message = describeDataLoadError(error, "danh sách người phụ trách");
          setAssignees([]);
          setAssigneesError(message);
          notify("error", message);
        })
        .finally(() => {
          if (active) setAssigneesLoading(false);
        });
    } else {
      setAssignees([]);
      setAssigneesError(null);
      setAssigneesLoading(false);
    }

    return () => {
      active = false;
      controller.abort();
    };
  }, [showSaleFilter, notify]);

  // Debounce ONLY the search text input; reset page = 1 atomically when search is applied so changing pages
  // then typing never fires an unfiltered page-1 request, and company/reset actions never fire duplicate requests.
  useEffect(() => {
    if (!shouldApplyDebouncedSearch(searchInput, listState.filters.search)) return;
    const trimmed = searchInput.trim();
    const timer = window.setTimeout(() => {
      setListState((current) => {
        if (!shouldApplyDebouncedSearch(trimmed, current.filters.search)) return current;
        return updateWorkerFilter(current, "search", trimmed);
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, listState.filters.search]);

  useEffect(() => {
    if (isRevokedGlobalView) {
      activeControllerRef.current?.abort();
      setData(null);
      setListError(null);
      setLoading(false);
      return;
    }

    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const requestId = ++requestSeqRef.current;
    const query = latestQueryRef.current;

    setLoading(true);
    setListError(null);
    api
      .get<PageResult<WorkerSummary>>("/workers", { params: query, signal: controller.signal })
      .then((response) => {
        if (!isLatestWorkerListRequest(requestId, requestSeqRef.current, controller.signal.aborted)) return;
        const validPage = clampPageAfterLoad(query.page, response.data.pagination.totalPages);
        if (validPage !== query.page) {
          setListState((current) => (current.page === validPage ? current : { ...current, page: validPage }));
          return;
        }
        setListError(null);
        setData(response.data);
      })
      .catch((error: unknown) => {
        const isCanceled =
          controller.signal.aborted ||
          (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ERR_CANCELED");
        if (!isLatestWorkerListRequest(requestId, requestSeqRef.current, isCanceled)) return;
        const message = describeDataLoadError(error, "danh sách công nhân");
        setData(null);
        setListError(message);
        notify("error", message);
      })
      .finally(() => {
        if (requestSeqRef.current === requestId) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isRevokedGlobalView, queryKey, effectiveScopeMode, reloadTick, notify]);

  async function remove(worker: WorkerSummary) {
    if (!window.confirm(`Xóa hồ sơ ${worker.fullName}?`)) return;
    try {
      await api.delete(`/workers/${worker.id}`);
      notify("success", "Đã xóa hồ sơ.");
      setReloadTick((tick) => tick + 1);
    } catch (error) {
      notify("error", getErrorMessage(error));
    }
  }

  const totalPages = Math.max(1, data?.pagination.totalPages ?? 1);
  const hasFilters = hasActiveWorkerFilters({ ...listState.filters, search: searchInput }, showSaleFilter);
  const tableStatus = resolveWorkersTableStatus({
    loading,
    error: listError,
    itemsCount: data?.items.length ?? 0,
    hasActiveFilters: hasFilters,
  });
  const paginationStatusText = formatPaginationStatus({
    loading,
    error: listError,
    pagination: data?.pagination,
  });

  const closeEditor = useCallback(() => setEditor(null), []);
  const handleEditorSaved = useCallback(() => {
    setEditor(null);
    setReloadTick((tick) => tick + 1);
  }, []);

  if (editor && canEdit) {
    return (
      <section className="content">
        <WorkerForm
          role={role}
          hasWorkerListGrant={hasWorkerListGrant}
          currentUser={currentUser}
          workerId={editor.id}
          notify={notify}
          onCancel={closeEditor}
          onSaved={handleEditorSaved}
        />
      </section>
    );
  }

  const listHeading =
    role === "nvvp"
      ? effectiveScopeMode === "all"
        ? "Danh sách công nhân tổng"
        : "Danh sách công nhân cá nhân"
      : role === "sale"
        ? "Danh sách cá nhân"
        : "Danh sách công nhân";

  return (
    <section className="content">
      <div className="section-heading">
        <div>
          <h2>{listHeading}</h2>
          <p>Danh sách tóm tắt, không hiển thị CCCD hay số tài khoản.</p>
        </div>
        {canEdit && <button className="button button-primary" onClick={() => setEditor({})}>Tạo hồ sơ</button>}
      </div>

      <div className="filter-bar" role="search" aria-label="Bộ lọc danh sách công nhân">
        <input
          type="search"
          aria-label="Tìm theo họ tên hoặc số điện thoại"
          placeholder="Tìm theo họ tên hoặc SĐT..."
          maxLength={120}
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
        />
        <select
          aria-label="Lọc theo công ty"
          value={listState.filters.companyId}
          onChange={(event) => {
            const value = event.target.value;
            setListState((current) => updateWorkerFilter(current, "companyId", value));
          }}
        >
          <option value="">Tất cả công ty</option>
          {companies.map((company) => (
            <option key={company.id} value={company.id}>{company.name}</option>
          ))}
        </select>
        {showSaleFilter && (
          <AssigneeFilterDropdown
            value={encodeAssigneeFilter(listState.filters)}
            assignees={assignees}
            loading={assigneesLoading}
            error={assigneesError}
            defaultOpen={initialAssigneeFilterOpen}
            onChange={(value) => {
              setListState((current) => updateWorkerAssigneeFilter(current, value));
            }}
          />
        )}
        <div
          className={
            createdDateMode === "custom"
              ? "created-date-filter created-date-filter-custom"
              : "created-date-filter"
          }
        >
          <select
            className="created-date-select"
            aria-label="Lọc theo ngày tạo"
            value={createdDateMode}
            onChange={(event) => {
              const nextMode = event.target.value as CreatedDateFilterMode;
              setCreatedDateMode(nextMode);
              if (nextMode === "all") {
                setListState((current) => applyCreatedDateModeChange(current, "all"));
                onClearCreatedDate?.();
              } else if (nextMode === "today") {
                const todayVn = getVietnamTodayDateString();
                setListState((current) => applyCreatedDateModeChange(current, "today", todayVn));
              }
            }}
          >
            <option value="all">Tất cả ngày</option>
            <option value="today">Hôm nay</option>
            <option value="custom">Chọn ngày</option>
          </select>
          {createdDateMode === "custom" && (
            <input
              type="date"
              className="created-date-input"
              aria-label="Chọn ngày tạo hồ sơ"
              value={listState.filters.createdDate ?? ""}
              onChange={(event) => {
                const pickedDate = event.target.value;
                setListState((current) => updateWorkerFilter(current, "createdDate", pickedDate));
                if (!pickedDate) {
                  setCreatedDateMode("all");
                  onClearCreatedDate?.();
                }
              }}
            />
          )}
        </div>
        <button
          type="button"
          className="button button-quiet"
          disabled={!hasFilters}
          onClick={() => {
            setSearchInput("");
            setCreatedDateMode("all");
            setListState((current) => resetWorkerFilters(current));
            onClearCreatedDate?.();
          }}
        >
          Xóa bộ lọc
        </button>
      </div>

      {listState.filters.createdDate && (
        <div
          className="active-filter-banner"
          role="status"
          data-active-created-date={listState.filters.createdDate}
        >
          <span>
            Đang lọc hồ sơ tạo ngày{" "}
            <strong>{formatVietnamDisplayDate(listState.filters.createdDate)}</strong>
            {listState.filters.createdDate === getVietnamTodayDateString() ? " (Hôm nay · UTC+7)" : " (UTC+7)"}
          </span>
          <button
            type="button"
            className="button button-quiet active-filter-clear-btn"
            onClick={() => {
              setCreatedDateMode("all");
              setListState((current) => updateWorkerFilter(current, "createdDate", ""));
              onClearCreatedDate?.();
            }}
          >
            Xóa lọc ngày tạo
          </button>
        </div>
      )}

      <div className="table-wrap">
        <table className="workers-table">
          <thead>
            <tr>
              <th className="workers-col-name">Họ tên</th>
              <th className="workers-col-dob">Ngày sinh</th>
              <th className="workers-col-phone">Điện thoại</th>
              <th className="workers-col-company">Công ty</th>
              {showSaleFilter && <th className="workers-col-assignee">Người phụ trách</th>}
              {(canEdit || effectiveCanDelete) && <th className="workers-col-actions"></th>}
            </tr>
          </thead>
          <tbody>
            {!loading &&
              !listError &&
              !isRevokedGlobalView &&
              data?.items.map((worker) => (
                <tr key={worker.id}>
                  <td className="workers-col-name">{worker.fullName}</td>
                  <td className="workers-col-dob">{worker.dateOfBirth}</td>
                  <td className="workers-col-phone">{worker.phone}</td>
                  <td className="workers-col-company">{worker.companyName}</td>
                  {showSaleFilter && <td className="workers-col-assignee">{formatWorkerAssignee(worker)}</td>}
                  {(canEdit || effectiveCanDelete) && (
                    <td className="workers-col-actions">
                      {canEdit && <button className="button button-quiet" onClick={() => setEditor({ id: worker.id })}>Sửa</button>}
                      {canEdit && effectiveCanDelete && " "}
                      {effectiveCanDelete && <button className="button button-danger" onClick={() => void remove(worker)}>Xóa</button>}
                    </td>
                  )}
                </tr>
              ))}
          </tbody>
        </table>
        {tableStatus.kind === "error" && (
          <div className="empty-state empty-state-error" role="alert">{tableStatus.message}</div>
        )}
        {(tableStatus.kind === "loading" || tableStatus.kind === "empty") && (
          <div className="empty-state" role="status">{tableStatus.message}</div>
        )}
      </div>

      <div className="pagination-bar" aria-label="Phân trang danh sách công nhân">
        <span>{paginationStatusText}</span>
        <div className="pagination-controls">
          <select
            aria-label="Số hồ sơ mỗi trang"
            disabled={loading || Boolean(listError)}
            value={listState.pageSize}
            onChange={(event) =>
              setListState((current) => updateWorkerPageSize(current, Number(event.target.value) as WorkerPageSize))
            }
          >
            {PAGE_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>{size} hồ sơ/trang</option>
            ))}
          </select>
          <button
            type="button"
            className="button button-quiet"
            disabled={loading || Boolean(listError) || listState.page <= 1}
            onClick={() => setListState((current) => updateWorkerPage(current, current.page - 1, totalPages))}
          >
            Trang trước
          </button>
          <button
            type="button"
            className="button button-quiet"
            disabled={loading || Boolean(listError) || listState.page >= totalPages}
            onClick={() => setListState((current) => updateWorkerPage(current, current.page + 1, totalPages))}
          >
            Trang sau
          </button>
        </div>
      </div>
    </section>
  );
}

function AuditPage({ notify }: Pick<Props, "notify">) {
  const [items, setItems] = useState<AuditLogEntry[] | null>(null);

  useEffect(() => {
    api
      .get<{ items: AuditLogEntry[] }>("/admin/audit-logs")
      .then((response) => setItems(response.data.items))
      .catch((error: unknown) => notify("error", getErrorMessage(error)));
  }, [notify]);

  return (
    <section className="content">
      <div className="section-heading">
        <div><h2>Nhật ký hoạt động</h2><p>200 thao tác quản trị gần nhất.</p></div>
      </div>
      <div className="table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th className="audit-col-time">Thời gian</th>
              <th className="audit-col-action">Hành động</th>
              <th className="audit-col-email">Người thực hiện</th>
              <th className="audit-col-email">Tài khoản bị tác động</th>
              <th className="audit-col-details">Chi tiết</th>
            </tr>
          </thead>
          <tbody>
            {items?.map((entry) => (
              <tr key={entry.id}>
                <td className="audit-col-time">{formatDate(entry.created_at)}</td>
                <td className="audit-col-action">{entry.action}</td>
                <td className="audit-col-email">{entry.actor_email}</td>
                <td className="audit-col-email">{entry.target_email}</td>
                <td className="audit-col-details">{entry.details}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {items && items.length === 0 && <div className="empty-state">Chưa có nhật ký.</div>}
      </div>
    </section>
  );
}

function AccountsAndPermissions({
  currentUserId,
  notify,
  initialUsers,
  initialUsersError,
  initialAccountFilter,
  initialEditingUserId,
}: Pick<
  Props,
  "currentUserId" | "notify" | "initialUsers" | "initialUsersError" | "initialAccountFilter" | "initialEditingUserId"
>) {
  const data = useAdminUsers(notify, { initialUsers, initialUsersError });
  return (
    <AccountsManagementPage
      currentUserId={currentUserId}
      notify={notify}
      initialAccountFilter={initialAccountFilter}
      initialEditingUserId={initialEditingUserId}
      {...data}
    />
  );
}

function OverviewPage({
  notify,
  onNavigate,
  initialOverview = null,
  initialOverviewError = null,
}: Pick<Props, "notify" | "onNavigate" | "initialOverview" | "initialOverviewError">) {
  const [overview, setOverview] = useState<AdminOverview | null>(initialOverview);
  const [loading, setLoading] = useState(!initialOverview && !initialOverviewError);
  const [loadError, setLoadError] = useState<string | null>(initialOverviewError);
  const requestSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const requestId = ++requestSeqRef.current;

    setLoading(true);
    setLoadError(null);
    try {
      const response = await api.get<AdminOverview>("/admin/overview", { signal: controller.signal });
      if (!isLatestWorkerListRequest(requestId, requestSeqRef.current, controller.signal.aborted)) return;
      setOverview(response.data);
      setLoadError(null);
    } catch (error) {
      const isCanceled =
        controller.signal.aborted ||
        (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ERR_CANCELED");
      if (!isLatestWorkerListRequest(requestId, requestSeqRef.current, isCanceled)) return;
      const message = describeDataLoadError(error, "số liệu tổng quan");
      setOverview(null);
      setLoadError(message);
      notify("error", message);
    } finally {
      if (requestSeqRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [notify]);

  useEffect(() => {
    void load();
    return () => {
      activeControllerRef.current?.abort();
    };
  }, [load]);

  const todayDate = overview?.workers.todayDate || getVietnamTodayDateString();
  const cards: {
    label: string;
    value: number;
    target: DashboardDestination;
    createdDate?: string;
    highlight?: boolean;
    wide?: boolean;
  }[] = overview
    ? [
        { label: "Tổng công nhân", value: overview.workers.total, target: "workers", highlight: true, wide: true },
        { label: "Công nhân mới hôm nay", value: overview.workers.newToday, target: "workers", createdDate: todayDate, wide: true },
        { label: "Tài khoản chờ duyệt", value: overview.accounts.pending, target: "accounts" },
        { label: "Tài khoản đang hoạt động", value: overview.accounts.active, target: "accounts" },
        { label: "Công ty", value: overview.companies, target: "companies" },
      ]
    : [];

  return (
    <section className="content">
      <div className="section-heading">
        <div>
          <h2>Tổng quan quản lý công nhân</h2>
          <p>Số liệu lấy trực tiếp từ hệ thống.</p>
        </div>
        <button type="button" className="button button-quiet" disabled={loading} onClick={() => void load()}>
          {loading ? "Đang tải..." : "Làm mới"}
        </button>
      </div>
      {loading ? (
        <div className="empty-state" role="status">Đang tải số liệu...</div>
      ) : loadError ? (
        <div className="empty-state empty-state-error" role="alert">{loadError}</div>
      ) : overview ? (
        <div className="dashboard-grid">
          {cards.map((card) => (
            <button
              type="button"
              key={card.label}
              data-dashboard-target={card.target}
              data-dashboard-created-date={card.createdDate}
              className={[
                "dashboard-card",
                card.highlight ? "dashboard-card-highlight" : "",
                card.wide ? "dashboard-card-wide" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onClick={() => onNavigate?.(card.target, card.createdDate ? { createdDate: card.createdDate } : undefined)}
            >
              <span>{card.label}</span>
              <strong>{card.value}</strong>
            </button>
          ))}
        </div>
      ) : (
        <div className="empty-state" role="status">Chưa có số liệu tổng quan.</div>
      )}
    </section>
  );
}

export function AdminPanel({
  view,
  currentUserId,
  currentUser,
  role = "admin",
  hasWorkerListGrant = true,
  canEdit = true,
  canDelete = true,
  initialCreatedDate = "",
  initialAssignees,
  initialAssigneeFilterOpen = false,
  initialListError = null,
  initialAssigneesError = null,
  initialOverview = null,
  initialOverviewError = null,
  initialUsers = null,
  initialUsersError = null,
  initialAccountFilter = "active",
  initialEditingUserId = null,
  onClearCreatedDate,
  onNavigate,
  notify,
}: Props) {
  if (view === "dashboard") {
    return (
      <OverviewPage
        notify={notify}
        onNavigate={onNavigate}
        initialOverview={initialOverview}
        initialOverviewError={initialOverviewError}
      />
    );
  }
  if (view === "accounts") {
    return (
      <AccountsAndPermissions
        currentUserId={currentUserId}
        notify={notify}
        initialUsers={initialUsers}
        initialUsersError={initialUsersError}
        initialAccountFilter={initialAccountFilter}
        initialEditingUserId={initialEditingUserId}
      />
    );
  }
  if (view === "workers" || view === "workers-all") {
    const scopeMode: WorkerListScopeMode = view === "workers-all" ? "all" : role === "admin" ? "all" : "mine";
    return (
      <WorkersAdminPage
        currentUser={currentUser}
        role={role}
        hasWorkerListGrant={hasWorkerListGrant}
        scopeMode={scopeMode}
        canEdit={canEdit}
        canDelete={canDelete}
        initialCreatedDate={initialCreatedDate}
        initialAssignees={initialAssignees}
        initialAssigneeFilterOpen={initialAssigneeFilterOpen}
        initialListError={initialListError}
        initialAssigneesError={initialAssigneesError}
        onClearCreatedDate={onClearCreatedDate}
        notify={notify}
      />
    );
  }
  return <AuditPage notify={notify} />;
}