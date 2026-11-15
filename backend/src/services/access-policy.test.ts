import assert from "node:assert/strict";
import test from "node:test";

import {
  canCreateWorker,
  canDeleteWorker,
  canListAssignableSales,
  canManageAccounts,
  canModifyWorker,
  canReadWorkerDetail,
  canViewWorkerList,
  decideLogin,
  guardAdminChange,
  isActiveAccount,
  isBusinessRole,
  newRegistrationDefaults,
  resolveWorkerListScope,
  roles,
  visibleCompanyIds,
  type AccountSnapshot,
} from "./access-policy.js";

const account = (
  role: string,
  status: AccountSnapshot["status"] = "approved",
  deletedAt: Date | null = null,
  id = `${role}-1`
): AccountSnapshot => ({
  id,
  role,
  status,
  deletedAt,
});

test("registration is always pending and never an admin or business role", () => {
  const defaults = newRegistrationDefaults();
  assert.equal(defaults.status, "pending");
  assert.notEqual(defaults.role, "admin");
  assert.equal(isActiveAccount({ role: defaults.role, status: defaults.status }), false);
});

test("login hides account existence: unknown email and wrong password are identical", () => {
  assert.deepEqual(decideLogin(null, false), { outcome: "invalid" });
  assert.deepEqual(decideLogin(null, true), { outcome: "invalid" });
  assert.deepEqual(decideLogin(account("sale", "pending"), false), { outcome: "invalid" });
});

test("account state is only revealed after the password matched", () => {
  assert.equal(decideLogin(account("sale", "pending"), true).outcome, "pending");
  assert.equal(decideLogin(account("sale", "rejected"), true).outcome, "rejected");
  assert.equal(decideLogin(account("sale", "disabled"), true).outcome, "disabled");
  assert.equal(decideLogin(account("sale", "approved", new Date()), true).outcome, "disabled");
  assert.equal(decideLogin(account("user", "approved"), true).outcome, "pending");
  assert.equal(decideLogin(account("admin"), true).outcome, "ok");
});

test("pending, rejected, disabled and deleted accounts have no internal access", () => {
  for (const status of ["pending", "rejected", "disabled"] as const) {
    assert.equal(isActiveAccount(account("admin", status)), false);
    assert.equal(canManageAccounts(account("admin", status)), false);
    assert.equal(canViewWorkerList(account("admin", status)), false);
  }
  assert.equal(isActiveAccount(account("admin", "approved", new Date())), false);
});

test("a role change takes effect on the next evaluation", () => {
  assert.equal(canManageAccounts(account("admin")), true);
  assert.equal(canManageAccounts(account("sale")), false);
  assert.equal(canViewWorkerList(account("nvvp"), { hasWorkerListGrant: true }), true);
  assert.equal(canViewWorkerList(account("nvvp"), { hasWorkerListGrant: false }), false);
  assert.equal(canViewWorkerList(account("sale")), true);
});

test("only admin manages accounts", () => {
  for (const role of ["sale", "nvvp", "user", "manager"]) assert.equal(canManageAccounts(account(role)), false);
});

test("only Admin, Sale and NVVP are business roles; manager is gone", () => {
  assert.deepEqual([...roles], ["admin", "sale", "nvvp"]);
  assert.equal(isBusinessRole("manager"), false);
});

test("the removed manager role has no access at all, even approved with a grant", () => {
  const manager = account("manager");
  const grant = { hasWorkerListGrant: true };
  assert.equal(isActiveAccount(manager), false);
  assert.equal(canViewWorkerList(manager, grant), false);
  assert.equal(canModifyWorker(manager), false);
  assert.equal(canReadWorkerDetail(manager), false);
  assert.equal(canCreateWorker(manager), false);
  assert.equal(canDeleteWorker(manager), false);
  assert.equal(canManageAccounts(manager), false);
  assert.deepEqual(visibleCompanyIds(manager, grant), []);
  assert.equal(decideLogin(manager, true).outcome, "no-role");
  assert.equal(decideLogin({ ...manager, status: "pending" }, true).outcome, "pending");
  assert.equal(guardAdminChange({ actorId: "a1", target: { id: "m1", ...manager }, activeAdminCount: 2, change: { type: "set-role", role: "manager" } }).allowed, false);
});

test("sale views and edits only profiles assigned to that sale, and never deletes", () => {
  const saleA = account("sale", "approved", null, "sale-a");
  const saleB = account("sale", "approved", null, "sale-b");

  assert.equal(canViewWorkerList(saleA), true);
  assert.deepEqual(resolveWorkerListScope(saleA), { saleUserId: "sale-a" });
  assert.equal(canCreateWorker(saleA), true);
  assert.equal(canDeleteWorker(saleA), false);

  assert.equal(canReadWorkerDetail(saleA, {}, { saleUserId: "sale-a" }), true);
  assert.equal(canReadWorkerDetail(saleA, {}, { saleUserId: "sale-b" }), false);
  assert.equal(canReadWorkerDetail(saleA, {}, { saleUserId: null }), false);

  assert.equal(canModifyWorker(saleA, {}, { saleUserId: "sale-a" }), true);
  assert.equal(canModifyWorker(saleA, {}, { saleUserId: "sale-b" }), false);
  assert.equal(canModifyWorker(saleB, {}, { saleUserId: "sale-b" }), true);
});

test("nvvp with an Admin grant manages all profiles; ungranted nvvp has no worker access", () => {
  const nvvp = account("nvvp", "approved", null, "nvvp-1");
  const grant = { hasWorkerListGrant: true };

  assert.equal(canViewWorkerList(nvvp), false);
  assert.equal(canCreateWorker(nvvp), false);
  assert.equal(canReadWorkerDetail(nvvp, {}, { saleUserId: "sale-a" }), false);
  assert.equal(canModifyWorker(nvvp, {}, { saleUserId: "sale-a" }), false);
  assert.equal(canDeleteWorker(nvvp), false);

  assert.equal(canViewWorkerList(nvvp, grant), true);
  assert.equal(resolveWorkerListScope(nvvp, grant), null);
  assert.equal(canCreateWorker(nvvp, grant), true);
  assert.equal(canReadWorkerDetail(nvvp, grant, { saleUserId: "sale-a" }), true);
  assert.equal(canReadWorkerDetail(nvvp, grant, { saleUserId: null }), true);
  assert.equal(canModifyWorker(nvvp, grant, { saleUserId: "sale-a" }), true);
  assert.equal(canModifyWorker(nvvp, grant, { saleUserId: null }), true);
  assert.equal(canDeleteWorker(nvvp, grant), true);
});

test("admin manages all worker profiles regardless of sale assignment", () => {
  const admin = account("admin", "approved", null, "admin-1");
  assert.equal(canViewWorkerList(admin), true);
  assert.equal(resolveWorkerListScope(admin), null);
  assert.equal(canCreateWorker(admin), true);
  assert.equal(canReadWorkerDetail(admin, {}, { saleUserId: "sale-a" }), true);
  assert.equal(canModifyWorker(admin, {}, { saleUserId: "sale-a" }), true);
  assert.equal(canDeleteWorker(admin), true);
});

test("admin and granted nvvp see every company and can list assignable Sales; sale and ungranted nvvp cannot", () => {
  assert.equal(visibleCompanyIds(account("admin")), null);
  assert.deepEqual(visibleCompanyIds(account("sale")), []);
  assert.equal(visibleCompanyIds(account("nvvp"), { hasWorkerListGrant: true }), null);

  assert.equal(canListAssignableSales(account("admin")), true);
  assert.equal(canListAssignableSales(account("nvvp"), { hasWorkerListGrant: true }), true);
  assert.equal(canListAssignableSales(account("nvvp"), { hasWorkerListGrant: false }), false);
  assert.equal(canListAssignableSales(account("sale")), false);
  assert.equal(canListAssignableSales(account("admin", "pending")), false);
});

test("sale and granted nvvp can create profiles; ungranted nvvp and pending accounts cannot", () => {
  assert.equal(canCreateWorker(account("sale")), true);
  assert.equal(canCreateWorker(account("nvvp")), false);
  assert.equal(canCreateWorker(account("nvvp"), { hasWorkerListGrant: true }), true);
  assert.equal(canCreateWorker(account("sale", "pending")), false);
  assert.equal(canCreateWorker(account("user")), false);
});

test("the last admin and the acting admin cannot be locked out", () => {
  const admin = { ...account("admin"), id: "a1" };
  const base = { actorId: "a1", target: admin, activeAdminCount: 1 };
  assert.equal(guardAdminChange({ ...base, change: { type: "delete" } }).allowed, false);
  assert.equal(guardAdminChange({ ...base, change: { type: "set-role", role: "sale" } }).allowed, false);
  assert.equal(guardAdminChange({ ...base, change: { type: "set-status", status: "disabled" } }).allowed, false);
  assert.equal(guardAdminChange({ ...base, activeAdminCount: 3, change: { type: "delete" } }).allowed, false);
  assert.equal(
    guardAdminChange({ actorId: "a2", target: admin, activeAdminCount: 2, change: { type: "set-role", role: "sale" } }).allowed,
    true
  );
  assert.equal(guardAdminChange({ ...base, change: { type: "set-role", role: "admin" } }).allowed, true);
});

test("unknown roles are rejected", () => {
  const sale = { id: "s1", ...account("sale") };
  assert.equal(guardAdminChange({ actorId: "a1", target: sale, activeAdminCount: 1, change: { type: "set-role", role: "root" } }).allowed, false);
});

test("grants are useless for accounts that are not approved", () => {
  const grant = { hasWorkerListGrant: true };
  for (const status of ["pending", "rejected", "disabled"] as const) {
    assert.equal(canViewWorkerList(account("nvvp", status), grant), false);
    assert.equal(canCreateWorker(account("sale", status)), false);
  }
  assert.equal(canViewWorkerList(account("nvvp", "approved", new Date()), grant), false);
});

test("legacy user role has no permission even when approved", () => {
  const legacy = account("user", "approved");
  const grant = { hasWorkerListGrant: true };
  assert.equal(isActiveAccount(legacy), false);
  assert.equal(canManageAccounts(legacy), false);
  assert.equal(canViewWorkerList(legacy, grant), false);
  assert.equal(canModifyWorker(legacy), false);
});

test("admin may change another admin when at least two active admins exist", () => {
  const other = { id: "a2", ...account("admin") };
  assert.equal(guardAdminChange({ actorId: "a1", target: other, activeAdminCount: 2, change: { type: "delete" } }).allowed, true);
});
