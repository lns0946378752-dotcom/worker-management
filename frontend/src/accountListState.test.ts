import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AdminPanel } from "./AdminPanel";
import type { AdminUser } from "./api";
import {
  NVVP_GRANT_DESCRIPTION,
  computeAccountEditPlan,
  filterAccounts,
  isSelfAccount,
  removeRoleDraft,
  resolveAccountsTableStatus,
  resolveApprovalRoleDraft,
  resolveEditableRoleDraft,
} from "./accountListState";

const sampleUsers: AdminUser[] = [
  {
    id: "admin-self",
    fullName: "Admin Chính",
    email: "admin@example.test",
    role: "admin",
    status: "approved",
    createdAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
    hasWorkerListGrant: false,
  },
  {
    id: "nvvp-granted",
    fullName: "Nguyễn NVVP Có Quyền",
    email: "nvvp1@example.test",
    role: "nvvp",
    status: "approved",
    createdAt: "2026-10-02T00:00:00.000Z",
    deletedAt: null,
    hasWorkerListGrant: true,
  },
  {
    id: "sale-active",
    fullName: "Trần Sale A",
    email: "sale1@example.test",
    role: "sale",
    status: "approved",
    createdAt: "2026-10-03T00:00:00.000Z",
    deletedAt: null,
    hasWorkerListGrant: false,
  },
  {
    id: "pending-user",
    fullName: "Lê Chờ Duyệt",
    email: "pending@example.test",
    role: "user",
    status: "pending",
    createdAt: "2026-10-04T00:00:00.000Z",
    deletedAt: null,
    hasWorkerListGrant: false,
  },
  {
    id: "rejected-user",
    fullName: "Phạm Từ Chối",
    email: "rejected@example.test",
    role: "user",
    status: "rejected",
    createdAt: "2026-10-05T00:00:00.000Z",
    deletedAt: null,
    hasWorkerListGrant: false,
  },
  {
    id: "disabled-nvvp",
    fullName: "Hoàng Vô Hiệu Hóa",
    email: "disabled@example.test",
    role: "nvvp",
    status: "disabled",
    createdAt: "2026-10-06T00:00:00.000Z",
    deletedAt: null,
    hasWorkerListGrant: false,
  },
  {
    id: "deleted-sale",
    fullName: "Đỗ Đã Xóa",
    email: "deleted@example.test",
    role: "sale",
    status: "disabled",
    createdAt: "2026-10-07T00:00:00.000Z",
    deletedAt: "2026-10-10T00:00:00.000Z",
    hasWorkerListGrant: false,
  },
];

test("1. filterAccounts separates active (default), pending, approved, rejected, disabled, and deleted strictly + combines with search", () => {
  // Default "active" hides BOTH disabled and soft-deleted
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "active", search: "" }).map((u) => u.id),
    ["admin-self", "nvvp-granted", "sale-active", "pending-user", "rejected-user"]
  );

  // "disabled" returns ONLY status='disabled' AND deleted_at IS NULL (never soft-deleted)
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "disabled", search: "" }).map((u) => u.id),
    ["disabled-nvvp"]
  );

  // "deleted" returns ONLY deleted_at IS NOT NULL regardless of status
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "deleted", search: "" }).map((u) => u.id),
    ["deleted-sale"]
  );

  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "pending", search: "" }).map((u) => u.id),
    ["pending-user"]
  );
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "approved", search: "" }).map((u) => u.id),
    ["admin-self", "nvvp-granted", "sale-active"]
  );
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "rejected", search: "" }).map((u) => u.id),
    ["rejected-user"]
  );

  // Search by name or email (case-insensitive)
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "active", search: "SALE1@example" }).map((u) => u.id),
    ["sale-active"]
  );
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "active", search: "Chờ Duyệt" }).map((u) => u.id),
    ["pending-user"]
  );
  assert.deepEqual(
    filterAccounts(sampleUsers, { filter: "deleted", search: "Đã Xóa" }).map((u) => u.id),
    ["deleted-sale"]
  );
});

test("2. roleDraft normalization avoids blank selects for legacy/invalid roles and removeRoleDraft cleans up after approve/reject", () => {
  assert.equal(resolveEditableRoleDraft("user"), "");
  assert.equal(resolveEditableRoleDraft("admin"), "");
  assert.equal(resolveEditableRoleDraft("manager"), "");
  assert.equal(resolveEditableRoleDraft("sale"), "sale");
  assert.equal(resolveEditableRoleDraft("nvvp"), "nvvp");

  assert.equal(resolveApprovalRoleDraft(undefined, "user"), "");
  assert.equal(resolveApprovalRoleDraft("invalid", "user"), "");
  assert.equal(resolveApprovalRoleDraft(undefined, "nvvp"), "nvvp");
  assert.equal(resolveApprovalRoleDraft("sale", "user"), "sale");

  const nextDrafts = removeRoleDraft({ "pending-user": "sale", "other-user": "nvvp" }, "pending-user");
  assert.deepEqual(nextDrafts, { "other-user": "nvvp" });
  assert.equal(isSelfAccount("ADMIN-SELF", "admin-self"), true);
});

test("3. computeAccountEditPlan enforces Sale->NVVP no auto-grant, NVVP->Sale revoke warning, Save enablement, and Admin/deleted guards", () => {
  const saleUser = sampleUsers.find((u) => u.id === "sale-active")!;
  const nvvpGranted = sampleUsers.find((u) => u.id === "nvvp-granted")!;
  const adminUser = sampleUsers.find((u) => u.id === "admin-self")!;
  const pendingUser = sampleUsers.find((u) => u.id === "pending-user")!;
  const deletedUser = sampleUsers.find((u) => u.id === "deleted-sale")!;

  // No changes -> canSave false
  assert.equal(computeAccountEditPlan(saleUser, { role: "sale", hasWorkerListGrant: false }).canSave, false);

  // Sale -> NVVP without checking grant: roleChanged only, grantAction null (never auto-grants!)
  const saleToNvvpNoGrant = computeAccountEditPlan(saleUser, { role: "nvvp", hasWorkerListGrant: false });
  assert.deepEqual(saleToNvvpNoGrant, {
    editable: true,
    isAdmin: false,
    canSave: true,
    hasChanges: true,
    roleChanged: true,
    grantAction: null,
    warnGrantRevoke: false,
  });

  // Sale -> NVVP WITH explicit grant check: roleChanged + grantAction="grant"
  const saleToNvvpWithGrant = computeAccountEditPlan(saleUser, { role: "nvvp", hasWorkerListGrant: true });
  assert.equal(saleToNvvpWithGrant.canSave, true);
  assert.equal(saleToNvvpWithGrant.roleChanged, true);
  assert.equal(saleToNvvpWithGrant.grantAction, "grant");

  // NVVP (granted) -> Sale: warnGrantRevoke=true, roleChanged=true, grantAction=null (Backend revokes on PATCH /role)
  const nvvpToSale = computeAccountEditPlan(nvvpGranted, { role: "sale", hasWorkerListGrant: false });
  assert.deepEqual(nvvpToSale, {
    editable: true,
    isAdmin: false,
    canSave: true,
    hasChanges: true,
    roleChanged: true,
    grantAction: null,
    warnGrantRevoke: true,
  });

  // NVVP staying NVVP and revoking grant only
  const revokeOnly = computeAccountEditPlan(nvvpGranted, { role: "nvvp", hasWorkerListGrant: false });
  assert.equal(revokeOnly.canSave, true);
  assert.equal(revokeOnly.roleChanged, false);
  assert.equal(revokeOnly.grantAction, "revoke");

  // Admin, pending, and deleted accounts cannot be saved
  assert.equal(computeAccountEditPlan(adminUser, { role: "sale", hasWorkerListGrant: false }).canSave, false);
  assert.equal(computeAccountEditPlan(pendingUser, { role: "sale", hasWorkerListGrant: false }).canSave, false);
  assert.equal(computeAccountEditPlan(deletedUser, { role: "nvvp", hasWorkerListGrant: true }).canSave, false);
});

test("4. Unified #accounts SSR renders each account ONCE, separates loading/error/empty, hides self/deleted actions, and renders Edit Dialog with Page 4 NVVP description", () => {
  // Loading state
  assert.deepEqual(resolveAccountsTableStatus({ loading: true, error: null, itemsCount: 0 }), {
    kind: "loading",
    message: "Đang tải danh sách tài khoản...",
  });
  const loadingHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "accounts",
      currentUserId: "admin-self",
      role: "admin",
      notify: () => undefined,
    })
  );
  assert.match(loadingHtml, /role="status">Đang tải danh sách tài khoản\.\.\.<\/div>/);
  assert.doesNotMatch(loadingHtml, /Không có tài khoản phù hợp\./);

  // Error state never displays empty state
  const errorHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "accounts",
      currentUserId: "admin-self",
      role: "admin",
      initialUsersError: "Máy chủ gặp lỗi khi tải danh sách tài khoản (HTTP 500).",
      notify: () => undefined,
    })
  );
  assert.match(errorHtml, /empty-state-error" role="alert">Máy chủ gặp lỗi khi tải danh sách tài khoản \(HTTP 500\)\.<\/div>/);
  assert.doesNotMatch(errorHtml, /Không có tài khoản phù hợp\./);

  // Default active view: single table, each active user appears ONCE, disabled & deleted hidden, self row has truly empty action cell
  const activeHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "accounts",
      currentUserId: "admin-self",
      role: "admin",
      initialUsers: sampleUsers,
      notify: () => undefined,
    })
  );
  assert.doesNotMatch(activeHtml, /permissions-table/, "must have only one unified accounts table");
  assert.equal((activeHtml.match(/data-account-id="nvvp-granted"/g) ?? []).length, 1, "each account must appear only once");
  assert.equal((activeHtml.match(/data-account-id="sale-active"/g) ?? []).length, 1);
  assert.doesNotMatch(activeHtml, /data-account-id="disabled-nvvp"/, "disabled account hidden in default active view");
  assert.doesNotMatch(activeHtml, /data-account-id="deleted-sale"/, "deleted account hidden in default active view");
  // Self row has truly empty <td class="accounts-col-actions" data-label="Thao tác"></td>
  assert.match(activeHtml, /data-account-id="admin-self"[\s\S]*?<td class="accounts-col-actions" data-label="Thao tác"><\/td>/);
  // Approved non-self row has Chỉnh sửa, Vô hiệu hóa, Xóa
  assert.match(activeHtml, /data-account-id="nvvp-granted"[\s\S]*?>Chỉnh sửa<[\s\S]*?>Vô hiệu hóa<[\s\S]*?>Xóa</);

  // Disabled filter view shows Kích hoạt lại and never shows deleted user
  const disabledHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "accounts",
      currentUserId: "admin-self",
      role: "admin",
      initialUsers: sampleUsers,
      initialAccountFilter: "disabled",
      notify: () => undefined,
    })
  );
  assert.match(disabledHtml, /data-account-id="disabled-nvvp"/);
  assert.match(disabledHtml, />Kích hoạt lại</);
  assert.doesNotMatch(disabledHtml, /data-account-id="deleted-sale"/);

  // Deleted filter view shows Đã xóa with ZERO action buttons (empty td)
  const deletedHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "accounts",
      currentUserId: "admin-self",
      role: "admin",
      initialUsers: sampleUsers,
      initialAccountFilter: "deleted",
      notify: () => undefined,
    })
  );
  assert.match(deletedHtml, /data-account-id="deleted-sale"[\s\S]*?>Đã xóa<[\s\S]*?<td class="accounts-col-actions" data-label="Thao tác"><\/td>/);
  assert.doesNotMatch(deletedHtml, />Kích hoạt lại<|>Chỉnh sửa<|>Duyệt</);

  // Edit dialog opened on NVVP granted displays role select, NVVP grant checkbox, updated Page 4 description, Save & Cancel
  const editDialogHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "accounts",
      currentUserId: "admin-self",
      role: "admin",
      initialUsers: sampleUsers,
      initialEditingUserId: "nvvp-granted",
      notify: () => undefined,
    })
  );
  assert.match(editDialogHtml, /role="dialog"[^>]*aria-label="Chỉnh sửa tài khoản và phân quyền"/);
  assert.match(editDialogHtml, /Quyền xem Danh sách tổng/);
  assert.ok(editDialogHtml.includes(NVVP_GRANT_DESCRIPTION));
  assert.match(editDialogHtml, />Hủy<\/button>/);
  assert.match(editDialogHtml, /disabled="">Lưu<\/button>/);
});

