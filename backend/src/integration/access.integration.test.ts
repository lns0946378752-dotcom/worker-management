import "./test-db-guard.js";

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

import { sequelize } from "../models/index.js";
import app from "../app.js";
import { ensureSchemaReady, execute, select } from "../services/access-repository.js";
import { cleanupReplacedIdCardFiles, isStorageKeyActiveInDb, workerService } from "../services/worker-service.js";
import { signAccessToken } from "../utils/access-token.js";
import {
  enqueueIdCardCleanup,
  readCleanupQueue,
  removeIdCardFileQuietly,
  removeKeysFromCleanupQueue,
  resolveSafeStoragePath,
  validateIdCardPayload,
} from "../utils/id-card-storage.js";
import { assertTestDatabase, TEST_DATABASE } from "./test-db-guard.js";

/*
  Integration tests against the REAL SQL queries, on WorkerManagement_Test only (see test-db-guard.ts).
  All data is fake and removed in `after`, scoped by a random run id in the e-mail / company name.
  Login is rate limited to 10 attempts per window, so only a handful of real logins are made;
  other actors use tokens signed for their id (the server still re-reads role/status from the database).
*/
const run = randomBytes(4).toString("hex");
const email = (tag: string) => `itest-${tag}-${run}@example.test`;
const emailPattern = `itest-%-${run}@example.test`;
const companyPrefix = `ITEST-${run}`;
const password = `Pw-${randomUUID()}`;
const adminPassword = `Pw-${randomUUID()}`;

let baseUrl = "";
let server: ReturnType<typeof app.listen>;
let adminId = "";
let adminToken = "";
let companyA = "";
let companyB = "";
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const nationalIds: string[] = [];
const bankNumbers: string[] = [];
let workerA = "";
let workerB = "";

async function api(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status: response.status, json, text };
}

const lower = (value: unknown) => String(value).toLowerCase();
const digits = (length: number) => Array.from({ length }, () => Math.floor(Math.random() * 10)).join("");

function workerBody(companyId?: string, extra: Record<string, unknown> = {}) {
  const nationalId = digits(12);
  const bankAccountNumber = digits(12);
  nationalIds.push(nationalId);
  bankNumbers.push(bankAccountNumber);
  return {
    fullName: "Nguyen Van Test",
    dateOfBirth: "1995-05-05",
    phone: `09${digits(8)}`,
    gender: "male" as const,
    nationalId,
    bankName: "Test Bank",
    bankAccountNumber,
    ...(companyId ? { companyId } : {}),
    ...extra,
  };
}

async function userRow(tag: string) {
  const [row] = await select("SELECT id, role, status, deleted_at, approved_by, password_hash FROM dbo.users WHERE email = :email", {
    email: email(tag),
  });
  return row;
}

async function register(tag: string) {
  const result = await api("POST", "/api/auth/register", undefined, { fullName: `ITEST ${tag}`, email: email(tag), password });
  assert.equal(result.status, 201, `register ${tag}`);
  const row = await userRow(tag);
  ids[tag] = lower(row.id);
  tokens[tag] = signAccessToken({ id: ids[tag], email: email(tag) });
}

async function setStatus(tag: string, status: string, role?: string) {
  return api("PATCH", `/api/admin/users/${ids[tag]}/status`, adminToken, role ? { status, role } : { status });
}

before(async () => {
  assert.equal(sequelize.config.database, TEST_DATABASE, "Sequelize is not configured for the test database");
  await assertTestDatabase((sql) => select(sql));
  await sequelize.authenticate();
  await ensureSchemaReady();

  const hash = await bcrypt.hash(adminPassword, 10);
  await execute(
    `INSERT INTO dbo.users (full_name, email, password_hash, role, status, status_changed_at)
     VALUES (:name, :email, :hash, 'admin', 'approved', SYSUTCDATETIME())`,
    { name: "ITEST admin", email: email("admin"), hash }
  );
  adminId = lower((await userRow("admin")).id);
  await execute(
    `INSERT INTO dbo.users (full_name, email, password_hash, role, status, status_changed_at)
     VALUES (:name, :email, :hash, 'sale', 'approved', SYSUTCDATETIME())`,
    { name: "ITEST sale2", email: email("sale2"), hash }
  );
  ids.sale2 = lower((await userRow("sale2")).id);
  tokens.sale2 = signAccessToken({ id: ids.sale2, email: email("sale2") });
  for (const suffix of ["A", "B"]) {
    await execute("INSERT INTO dbo.companies (name, district) VALUES (:name, N'ITEST')", { name: `${companyPrefix}-${suffix}` });
  }
  const companies = await select("SELECT id, name FROM dbo.companies WHERE name LIKE :prefix ORDER BY name", { prefix: `${companyPrefix}-%` });
  companyA = lower(companies[0].id);
  companyB = lower(companies[1].id);

  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    await assertTestDatabase((sql) => select(sql));
    const scope = "(SELECT id FROM dbo.users WHERE email LIKE :pattern)";
    const workerScope = `(SELECT id FROM dbo.worker_profiles WHERE created_by IN ${scope} OR company_id IN (SELECT id FROM dbo.companies WHERE name LIKE :prefix))`;
    const r = { pattern: emailPattern, prefix: `${companyPrefix}-%` };
    const fileRows = await select(
      `SELECT storage_key FROM dbo.worker_profile_files WHERE worker_profile_id IN ${workerScope} OR uploaded_by IN ${scope}`,
      r
    );
    for (const fileRow of fileRows) {
      await removeIdCardFileQuietly(String(fileRow.storage_key));
    }
    await execute(
      `DELETE FROM dbo.worker_profile_files WHERE worker_profile_id IN ${workerScope} OR uploaded_by IN ${scope}`,
      r
    );
    await execute(`DELETE FROM dbo.audit_logs WHERE actor_user_id IN ${scope} OR target_user_id IN ${scope}`, r);
    await execute(`DELETE FROM dbo.worker_list_grants WHERE user_id IN ${scope} OR granted_by IN ${scope} OR revoked_by IN ${scope}`, r);
    await execute(
      `DELETE FROM dbo.worker_profiles WHERE created_by IN ${scope} OR company_id IN (SELECT id FROM dbo.companies WHERE name LIKE :prefix)`,
      r
    );
    await execute("DELETE FROM dbo.companies WHERE name LIKE :prefix", r);
    await execute("UPDATE dbo.users SET approved_by = NULL WHERE email LIKE :pattern", r);
    await execute("DELETE FROM dbo.users WHERE email LIKE :pattern", r);
  } finally {
    await sequelize.close();
  }
});

test("registration creates a pending role-less account without a token and ignores role/status in the body", async () => {
  const response = await api("POST", "/api/auth/register", undefined, {
    fullName: "ITEST sale",
    email: email("sale").toUpperCase(),
    password,
    role: "admin",
    status: "approved",
  });
  assert.equal(response.status, 201);
  assert.equal(response.json.token, undefined);

  const row = await userRow("sale");
  assert.equal(row.role, "user");
  assert.equal(row.status, "pending");
  assert.match(String(row.password_hash), /^\$2[aby]\$/);
  assert.notEqual(row.password_hash, password);
  ids.sale = lower(row.id);
  tokens.sale = signAccessToken({ id: ids.sale, email: email("sale") });

  for (const tag of ["nvvp", "mgr", "legacy", "rejected"]) await register(tag);
});

test("registration rejects duplicate e-mail and malformed input", async () => {
  const duplicate = await api("POST", "/api/auth/register", undefined, { fullName: "x", email: email("sale"), password });
  assert.equal(duplicate.status, 409);
  const invalid = await api("POST", "/api/auth/register", undefined, { fullName: "", email: "not-an-email", password: "short" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.message, "Trường này không được để trống.");
});

test("login: pending is refused only after the password is verified; wrong password and unknown e-mail look identical", async () => {
  const pending = await api("POST", "/api/auth/login", undefined, { email: email("sale"), password });
  assert.equal(pending.status, 403);
  assert.equal(pending.json.token, undefined);

  const wrong = await api("POST", "/api/auth/login", undefined, { email: email("sale"), password: `${password}-x` });
  const unknown = await api("POST", "/api/auth/login", undefined, { email: email("nobody"), password });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.json.message, unknown.json.message);
});

test("a pending account cannot use internal APIs even with a validly signed JWT", async () => {
  for (const path of ["/api/auth/me", "/api/workers", "/api/admin/users"]) {
    assert.equal((await api("GET", path, tokens.sale)).status, 403, path);
  }
});

test("admin logs in with the real password check", async () => {
  const response = await api("POST", "/api/auth/login", undefined, { email: email("admin"), password: adminPassword });
  assert.equal(response.status, 200);
  assert.equal(typeof response.json.token, "string");
  adminToken = response.json.token as string;
  assert.equal((await api("GET", "/api/auth/me", adminToken)).status, 200);
});

test("overview returns real counts to Admin, companies need a login, recruitment routes are gone", async () => {
  const overview = await api("GET", "/api/admin/overview", adminToken);
  assert.equal(overview.status, 200);
  const counts = overview.json as { workers: { total: unknown; newToday: unknown; todayDate: unknown }; accounts: { pending: unknown; active: unknown } };
  assert.equal(typeof counts.workers.total, "number");
  assert.equal(typeof counts.workers.newToday, "number");
  assert.equal(typeof counts.workers.todayDate, "string");
  assert.equal(typeof counts.accounts.pending, "number");
  assert.equal(typeof counts.accounts.active, "number");
  assert.equal((await api("GET", "/api/companies")).status, 401);
  assert.equal((await api("GET", "/api/companies", adminToken)).status, 200);
  for (const path of ["/api/vacancies", "/api/applications", "/api/dashboard"]) {
    assert.equal((await api("GET", path, adminToken)).status, 404, path);
  }
});

test("admin approves, rejects and assigns roles; state is written to the database", async () => {
  assert.equal((await setStatus("sale", "approved", "sale")).status, 200);
  assert.equal((await setStatus("nvvp", "approved", "nvvp")).status, 200);
  assert.equal((await setStatus("mgr", "approved", "manager")).status, 400);
  assert.equal((await userRow("mgr")).status, "pending");
  assert.equal((await setStatus("rejected", "rejected")).status, 200);
  const roleless = await setStatus("legacy", "approved");
  assert.equal(roleless.status, 400);
  assert.equal((await userRow("legacy")).status, "pending");
  // Assigning a role alone must neither approve a pending account nor work on a rejected one.
  const pendingRole = await api("PATCH", `/api/admin/users/${ids.legacy}/role`, adminToken, { role: "sale" });
  assert.equal(pendingRole.status, 409);
  assert.equal((await userRow("legacy")).status, "pending");
  assert.equal((await userRow("legacy")).role, "user");
  assert.equal((await api("PATCH", `/api/admin/users/${ids.rejected}/role`, adminToken, { role: "sale" })).status, 409);
  assert.equal((await userRow("rejected")).status, "rejected");
  // Legacy state that the API refuses to create: an approved account that still has the old 'user' role.
  await execute("UPDATE dbo.users SET status = 'approved' WHERE email = :email AND role = 'user'", { email: email("legacy") });
  // Migration 002: the database itself no longer stores the removed 'manager' role.
  await assert.rejects(
    execute("UPDATE dbo.users SET status = 'approved', role = 'manager' WHERE email = :email AND role = 'user'", { email: email("mgr") }),
    /CK_users_role_v3/
  );

  const sale = await userRow("sale");
  assert.equal(sale.role, "sale");
  assert.equal(sale.status, "approved");
  assert.equal(lower(sale.approved_by), adminId);
  assert.equal((await userRow("rejected")).status, "rejected");

  const list = await api("GET", "/api/admin/users", adminToken);
  assert.equal(list.status, 200);
  assert.doesNotMatch(list.text, /password|\$2[aby]\$/i);
});

test("approved sale can log in; rejected and legacy 'user' accounts cannot", async () => {
  assert.equal((await api("POST", "/api/auth/login", undefined, { email: email("sale"), password })).status, 200);
  const rejected = await api("POST", "/api/auth/login", undefined, { email: email("rejected"), password });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.json.token, undefined);
  const legacy = await api("POST", "/api/auth/login", undefined, { email: email("legacy"), password });
  assert.equal(legacy.status, 403);
  assert.equal((await api("GET", "/api/workers", tokens.legacy)).status, 403);
  assert.equal((await api("GET", "/api/workers", tokens.rejected)).status, 403);
});

test("non-admin roles cannot call admin APIs", async () => {
  for (const tag of ["sale", "nvvp"]) {
    assert.equal((await api("GET", "/api/admin/users", tokens[tag])).status, 403, tag);
    assert.equal((await api("PATCH", `/api/admin/users/${ids[tag]}/role`, tokens[tag], { role: "admin" })).status, 403, tag);
  }
  assert.equal((await api("PATCH", `/api/admin/users/${ids.sale}/status`, tokens.sale, { status: "approved", role: "admin" })).status, 403);
  assert.equal((await userRow("sale")).role, "sale");
});

test("sale creates profiles only for self (spoofed saleUserId & created_by are ignored), cannot transfer sale_user_id on PUT, and loses access when Admin reassigns", async () => {
  // Sale A creates a profile while attempting to spoof saleUserId (Sale B) and created_by (Admin) -> Backend forces both to Sale A
  const created = await api(
    "POST",
    "/api/workers",
    tokens.sale,
    workerBody(undefined, { saleUserId: ids.sale2, createdBy: adminId, created_by: adminId })
  );
  assert.equal(created.status, 201);
  const saleWorkerId = String(created.json.id);
  const [row] = await select("SELECT sale_user_id, created_by FROM dbo.worker_profiles WHERE id = :id", { id: saleWorkerId });
  assert.equal(lower(row.sale_user_id), ids.sale);
  assert.equal(lower(row.created_by), ids.sale);

  // Sale A edits own profile while attempting to change saleUserId to Sale B -> sale_user_id remains Sale A
  assert.equal((await api("PUT", `/api/workers/${saleWorkerId}`, tokens.sale, workerBody(undefined, { saleUserId: ids.sale2 }))).status, 200);
  const [afterSalePut] = await select("SELECT sale_user_id FROM dbo.worker_profiles WHERE id = :id", { id: saleWorkerId });
  assert.equal(lower(afterSalePut.sale_user_id), ids.sale);

  // Sale B cannot view or edit Sale A's profile
  assert.equal((await api("GET", `/api/workers/${saleWorkerId}`, tokens.sale2)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${saleWorkerId}`, tokens.sale2, workerBody())).status, 403);

  // Admin reassigns saleWorkerId to Sale B -> Sale A immediately loses access (403) despite created_by = Sale A; Sale B gains access (200)
  assert.equal((await api("PUT", `/api/workers/${saleWorkerId}`, adminToken, workerBody(undefined, { saleUserId: ids.sale2 }))).status, 200);
  assert.equal((await api("GET", `/api/workers/${saleWorkerId}`, tokens.sale)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${saleWorkerId}`, tokens.sale, workerBody())).status, 403);
  assert.equal((await api("PUT", `/api/workers/${saleWorkerId}`, tokens.sale2, workerBody())).status, 200);
  assert.equal((await api("DELETE", `/api/workers/${saleWorkerId}`, tokens.sale2)).status, 403);
});

test("the removed manager role cannot be assigned, stored, or used to get access", async () => {
  // The old company-assignment routes are gone.
  assert.equal((await api("PUT", `/api/admin/users/${ids.mgr}/companies/${companyA}`, adminToken)).status, 404);
  assert.equal((await api("DELETE", `/api/admin/users/${ids.mgr}/companies/${companyA}`, adminToken)).status, 404);
  // "manager" is not accepted as a role from the API, by role endpoint or by approval.
  assert.equal((await api("PATCH", `/api/admin/users/${ids.mgr}/role`, adminToken, { role: "manager" })).status, 400);
  assert.equal((await setStatus("mgr", "approved", "manager")).status, 400);

  // The rejected assignment left the account pending with its old role; it still gets no access.
  const mgr = await userRow("mgr");
  assert.equal(mgr.role, "user");
  assert.equal(mgr.status, "pending");

  const login = await api("POST", "/api/auth/login", undefined, { email: email("mgr"), password });
  assert.equal(login.status, 403);
  assert.equal(login.json.token, undefined);
  for (const [method, path] of [
    ["GET", "/api/auth/me"],
    ["GET", "/api/workers"],
  ]) {
    assert.equal((await api(method, path, tokens.mgr)).status, 403, `${method} ${path}`);
  }
  assert.equal((await api("POST", "/api/workers", tokens.mgr, workerBody(companyA))).status, 403);
});

test("admin creates profiles with Sale assignment, and Backend enforces duplicate nationalId (409) and non-existent companyId (400)", async () => {
  const bodyA = workerBody(companyA, { saleUserId: ids.sale });
  const first = await api("POST", "/api/workers", adminToken, bodyA);
  assert.equal(first.status, 201);
  workerA = String(first.json.id);
  const [rowA] = await select("SELECT sale_user_id FROM dbo.worker_profiles WHERE id = :id", { id: workerA });
  assert.equal(lower(rowA.sale_user_id), ids.sale);

  const bodyB = workerBody(companyB);
  const second = await api("POST", "/api/workers", adminToken, bodyB);
  assert.equal(second.status, 201);
  workerB = String(second.json.id);
  assert.equal((await api("GET", `/api/workers/${workerB}`, adminToken)).status, 200);

  // Duplicate nationalId on create and update, self-update keeping own nationalId, and non-existent companyId
  const dupCreate = await api("POST", "/api/workers", adminToken, workerBody(companyA, { nationalId: bodyA.nationalId }));
  assert.equal(dupCreate.status, 409);
  assert.equal(dupCreate.json.message, "Số CCCD/CMND này đã được sử dụng cho một hồ sơ khác.");

  await assert.rejects(
    () => workerService.update(workerB, workerBody(companyB, { nationalId: bodyA.nationalId }), undefined),
    { statusCode: 409, message: "Số CCCD/CMND này đã được sử dụng cho một hồ sơ khác." }
  );

  // Updating workerA while keeping its own nationalId succeeds without false duplicate error
  await workerService.update(workerA, { ...bodyA, fullName: "Nguyen Van A Updated" }, undefined);

  // Non-existent companyId on create -> 400 Bad Request
  const badCompanyCreate = await api("POST", "/api/workers", adminToken, workerBody(randomUUID()));
  assert.equal(badCompanyCreate.status, 400);
  assert.equal(badCompanyCreate.json.message, "Công ty đã chọn không tồn tại.");
});

test("nvvp without grant has personal scope; with grant accesses global list and transfers Sale, but only Admin can delete", async () => {
  // Ungranted NVVP: blocked from scope=all and from Sale's workerA
  assert.equal((await api("GET", "/api/workers?scope=all", tokens.nvvp)).status, 403);
  assert.equal((await api("GET", `/api/workers/${workerA}`, tokens.nvvp)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${workerA}`, tokens.nvvp, workerBody(companyA))).status, 403);
  assert.equal((await api("DELETE", `/api/workers/${workerA}`, tokens.nvvp)).status, 403);

  assert.equal((await api("PUT", `/api/admin/users/${ids.nvvp}/worker-list-grant`, adminToken)).status, 200);

  assert.equal((await api("GET", "/api/workers?scope=all", tokens.nvvp)).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerA}`, tokens.nvvp)).status, 200);
  assert.equal((await api("PUT", `/api/workers/${workerA}`, tokens.nvvp, workerBody(companyA))).status, 200);

  const created = await api("POST", "/api/workers", tokens.nvvp, workerBody(companyA, { saleUserId: ids.sale2 }));
  assert.equal(created.status, 201);
  const createdId = String(created.json.id);
  const [row] = await select("SELECT sale_user_id, nvvp_user_id, created_by FROM dbo.worker_profiles WHERE id = :id", { id: createdId });
  assert.equal(lower(row.sale_user_id), ids.sale2);
  assert.equal(row.nvvp_user_id, null);
  assert.equal(lower(row.created_by), ids.nvvp);
  // Only Admin can delete — even granted NVVP is refused (403)
  assert.equal((await api("DELETE", `/api/workers/${createdId}`, tokens.nvvp)).status, 403);

  assert.equal((await api("DELETE", `/api/admin/users/${ids.nvvp}/worker-list-grant`, adminToken)).status, 200);
  assert.equal((await api("GET", "/api/workers?scope=all", tokens.nvvp)).status, 403);
});

test("list responses never expose national id or bank account numbers", async () => {
  const list = await api("GET", "/api/workers", adminToken);
  assert.equal(list.status, 200);
  for (const secret of [...nationalIds, ...bankNumbers]) assert.ok(!list.text.includes(secret));
});

test("worker list filters, pagination, and /api/workers/sales enforce role boundaries on real SQL data", async () => {
  // 1. /api/workers/sales is accessible only to Admin and granted NVVP, and refused to Sale and ungranted NVVP
  assert.equal((await api("GET", "/api/workers/sales", tokens.nvvp)).status, 403);
  assert.equal((await api("GET", "/api/workers/sales", tokens.sale)).status, 403);

  const adminSalesRes = await api("GET", "/api/workers/sales", adminToken);
  assert.equal(adminSalesRes.status, 200);
  const saleIds = (adminSalesRes.json.items as { id: string }[]).map((s) => s.id);
  assert.ok(saleIds.includes(ids.sale));
  assert.ok(saleIds.includes(ids.sale2));
  assert.ok(!saleIds.includes(adminId));
  assert.ok(!saleIds.includes(ids.nvvp));

  // 2. Seed distinct worker profiles for filter & pagination tests (cleaned up automatically in after() via created_by)
  const tagName1 = `Tran Thi Hoa ${run}`;
  const tagName2 = `Le Van Minh ${run}`;
  const tagName3 = `Pham Quoc Bao ${run}`;
  const phone1 = "0912345001";
  const phone2 = "0912345002";
  const phone3 = "0988776003";
  const center1 = `Trung tam Bac Ninh ${run}`;
  const center2 = `Trung tam Hai Phong ${run}`;

  const w1 = await workerService.create(
    adminId,
    { fullName: tagName1, dateOfBirth: "1996-01-10", phone: phone1, gender: "female", centerName: center1, companyId: companyA },
    ids.sale
  );
  const w2 = await workerService.create(
    adminId,
    { fullName: tagName2, dateOfBirth: "1997-02-20", phone: phone2, gender: "male", centerName: center1, companyId: companyB },
    ids.sale2
  );
  const w3 = await workerService.create(
    adminId,
    { fullName: tagName3, dateOfBirth: "1998-03-15", phone: phone3, gender: "male", centerName: center2, companyId: companyA },
    ids.sale2
  );

  // Filter by fullName (search)
  const byName = await workerService.list(null, 1, 10, { search: `Thi Hoa ${run}` });
  assert.equal(byName.total, 1);
  assert.equal((byName.items[0] as { id: string }).id, w1.id);

  // Filter by phone (search)
  const byPhone = await workerService.list(null, 1, 10, { search: phone3 });
  assert.equal(byPhone.total, 1);
  assert.equal((byPhone.items[0] as { id: string }).id, w3.id);

  // Filter by companyId + search run tag
  const byCompany = await workerService.list(null, 1, 10, { search: run, companyId: companyA });
  assert.equal(byCompany.total, 2);
  assert.deepEqual(new Set((byCompany.items as { id: string }[]).map((i) => i.id)), new Set([w1.id, w3.id]));

  // Filter by centerName
  const byCenter = await workerService.list(null, 1, 10, { centerName: center1 });
  assert.equal(byCenter.total, 2);
  assert.deepEqual(new Set((byCenter.items as { id: string }[]).map((i) => i.id)), new Set([w1.id, w2.id]));

  // Filter by saleUserId (Admin / granted NVVP scope = null)
  const bySale2 = await workerService.list(null, 1, 10, { search: run, saleUserId: ids.sale2 });
  assert.equal(bySale2.total, 2);
  assert.deepEqual(new Set((bySale2.items as { id: string }[]).map((i) => i.id)), new Set([w2.id, w3.id]));

  // Combined filters: search + companyId + centerName + saleUserId
  const combined = await workerService.list(null, 1, 10, {
    search: "Minh",
    companyId: companyB,
    centerName: center1,
    saleUserId: ids.sale2,
  });
  assert.equal(combined.total, 1);
  assert.equal((combined.items[0] as { id: string }).id, w2.id);

  // Multi-page pagination with deterministic ordering (3 items matching `search: run`, pageSize = 2 -> page 1 has 2, page 2 has 1)
  const page1 = await api("GET", `/api/workers?page=1&pageSize=2&search=${encodeURIComponent(run)}`, adminToken);
  assert.equal(page1.status, 200);
  const p1Data = page1.json as { items: { id: string }[]; pagination: { page: number; pageSize: number; totalItems: number; totalPages: number } };
  assert.equal(p1Data.pagination.totalItems, 3);
  assert.equal(p1Data.pagination.totalPages, 2);
  assert.equal(p1Data.items.length, 2);

  const page2Data = await workerService.list(null, 2, 2, { search: run });
  assert.equal(page2Data.total, 3);
  assert.equal(page2Data.items.length, 1);

  const allPaginatedIds = [...p1Data.items.map((i) => i.id), ...(page2Data.items as { id: string }[]).map((i) => i.id)];
  assert.equal(new Set(allPaginatedIds).size, 3);
  assert.deepEqual(new Set(allPaginatedIds), new Set([w1.id, w2.id, w3.id]));

  // Sale cannot use saleUserId query parameter to see Sale 2's profiles or inflate totalItems
  const saleSpoofAttempt = await api(
    "GET",
    `/api/workers?search=${encodeURIComponent(run)}&saleUserId=${ids.sale2}`,
    tokens.sale
  );
  assert.equal(saleSpoofAttempt.status, 200);
  const spoofData = saleSpoofAttempt.json as { items: { id: string }[]; pagination: { totalItems: number } };
  assert.equal(spoofData.pagination.totalItems, 1);
  assert.deepEqual(spoofData.items.map((i) => i.id), [w1.id]);
});

test("ID-card upload, view, replace, active uniqueness, history preservation, and rollback safety", async () => {
  // Assign workerB to Sale 1 so we can verify Sale 1 (owner) vs Sale 2 (non-owner) & NVVP
  await workerService.update(workerB, workerBody(companyB), ids.sale);

  const jpeg1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0x02]);
  const jpeg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x03, 0x04, 0x05]);
  const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33]);

  const multipartUpload = async (path: string, token: string, bytes: Buffer, mime: string, name: string) => {
    const boundary = "----ItestIdCardBoundary12345";
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`,
      "utf8"
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const res = await fetch(`${baseUrl}${path}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body: Buffer.concat([head, bytes, tail]),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };

  // 1. Non-owning Sale 2 is refused (403) before any file write
  assert.equal((await multipartUpload(`/api/workers/${workerB}/id-card/front`, tokens.sale2, jpeg1, "image/jpeg", "f.jpg")).status, 403);

  // 2. Owning Sale 1 uploads front (JPEG) via HTTP multipart; Admin saves back (PNG)
  const upFront1 = await multipartUpload(`/api/workers/${workerB}/id-card/front`, tokens.sale, jpeg1, "image/jpeg", "front1.jpg");
  assert.equal(upFront1.status, 200);
  assert.doesNotMatch(upFront1.text, /storage_key|worker-ids/i);

  const backPayload = validateIdCardPayload(png1, "image/png");
  await workerService.saveIdCard(workerB, "back", {
    buffer: png1,
    ...backPayload,
    uploadedBy: adminId,
  });

  // Verify active rows in DB and physical files on disk
  const activeBeforeReplace = await select(
    "SELECT id, side, storage_key, mime_type, size_bytes, replaced_at FROM dbo.worker_profile_files WHERE worker_profile_id = :id AND replaced_at IS NULL",
    { id: workerB }
  );
  assert.equal(activeBeforeReplace.length, 2);
  const frontRow1 = activeBeforeReplace.find((r) => r.side === "front")!;
  const firstFrontKey = String(frontRow1.storage_key);
  const firstFrontPath = resolveSafeStoragePath(firstFrontKey);
  assert.deepEqual(await fs.readFile(firstFrontPath), jpeg1);

  // 3. View image via GET /api/workers/:id/id-card/:side and check metadata on workerService.getById
  const detailObj = (await workerService.getById(workerB)) as {
    idCards: { front: { hasImage: boolean; sizeBytes: number }; back: { hasImage: boolean; sizeBytes: number } };
  };
  assert.doesNotMatch(JSON.stringify(detailObj), /storage_key/i);
  assert.equal(detailObj.idCards.front.hasImage, true);
  assert.equal(detailObj.idCards.front.sizeBytes, jpeg1.length);
  assert.equal(detailObj.idCards.back.hasImage, true);
  assert.equal(detailObj.idCards.back.sizeBytes, png1.length);

  const streamRes = await fetch(`${baseUrl}/api/workers/${workerB}/id-card/front`, {
    headers: { authorization: `Bearer ${tokens.sale}` },
  });
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers.get("content-type"), "image/jpeg");
  assert.equal(streamRes.headers.get("cache-control"), "private, no-store");
  assert.equal(streamRes.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), jpeg1);

  // 4. Replace front image -> old row gets replaced_at IS NOT NULL, old physical file is deleted, new row is active
  const front2Payload = validateIdCardPayload(jpeg2, "image/jpeg");
  await workerService.saveIdCard(workerB, "front", {
    buffer: jpeg2,
    ...front2Payload,
    uploadedBy: ids.nvvp,
  });

  const allFrontRows = await select(
    "SELECT id, storage_key, size_bytes, replaced_at FROM dbo.worker_profile_files WHERE worker_profile_id = :id AND side = 'front' ORDER BY uploaded_at ASC",
    { id: workerB }
  );
  assert.equal(allFrontRows.length, 2);
  assert.ok(allFrontRows[0].replaced_at !== null, "old row must have replaced_at set");
  assert.equal(allFrontRows[1].replaced_at, null, "new row must be active");
  assert.equal(Number(allFrontRows[1].size_bytes), jpeg2.length);

  // Old physical file was removed; new physical file exists and matches jpeg2
  await assert.rejects(fs.access(firstFrontPath));
  const secondFrontKey = String(allFrontRows[1].storage_key);
  const secondFrontPath = resolveSafeStoragePath(secondFrontKey);
  assert.deepEqual(await fs.readFile(secondFrontPath), jpeg2);

  // 5. Rollback safety: if DB transaction fails (e.g. FK violation on uploaded_by), old active row & old file remain intact, no orphan file left
  const invalidUploader = randomUUID();
  const payload = validateIdCardPayload(jpeg1, "image/jpeg");
  await assert.rejects(
    workerService.saveIdCard(workerB, "front", {
      buffer: jpeg1,
      ...payload,
      uploadedBy: invalidUploader,
    })
  );

  const activeAfterFailedReplace = await select(
    "SELECT storage_key, size_bytes FROM dbo.worker_profile_files WHERE worker_profile_id = :id AND side = 'front' AND replaced_at IS NULL",
    { id: workerB }
  );
  assert.equal(activeAfterFailedReplace.length, 1);
  assert.equal(String(activeAfterFailedReplace[0].storage_key), secondFrontKey);
  assert.deepEqual(await fs.readFile(secondFrontPath), jpeg2);

  // 6. Post-DB-commit unlink failure: new file & DB commit succeed, old file is queued in persistent manifest and cleaned up safely on retry
  const jpeg3 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x07, 0x08, 0x09, 0x0a]);
  const front3Payload = validateIdCardPayload(jpeg3, "image/jpeg");
  const savedAfterUnlinkError = await workerService.saveIdCard(
    workerB,
    "front",
    {
      buffer: jpeg3,
      ...front3Payload,
      uploadedBy: adminId,
    },
    {
      unlinkFn: async () => {
        const err = new Error("Simulated EPERM after DB commit") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    }
  );
  assert.equal(savedAfterUnlinkError.hasImage, true);
  assert.equal(savedAfterUnlinkError.sizeBytes, jpeg3.length);

  const [activeAfter3] = await select(
    "SELECT storage_key FROM dbo.worker_profile_files WHERE worker_profile_id = :id AND side = 'front' AND replaced_at IS NULL",
    { id: workerB }
  );
  const thirdFrontKey = String(activeAfter3.storage_key);
  const thirdFrontPath = resolveSafeStoragePath(thirdFrontKey);

  // New file exists; old file still exists because unlink failed; old key is in persistent cleanup queue
  assert.deepEqual(await fs.readFile(thirdFrontPath), jpeg3);
  assert.deepEqual(await fs.readFile(secondFrontPath), jpeg2);
  assert.equal(await isStorageKeyActiveInDb(thirdFrontKey), true);
  assert.equal(await isStorageKeyActiveInDb(secondFrontKey), false);
  assert.ok((await readCleanupQueue()).includes(secondFrontKey));

  // Even if the active key is enqueued by mistake, cleanupReplacedIdCardFiles refuses to delete it,
  // keeps it in the queue for future inspection, and cleans up only secondFrontKey
  await enqueueIdCardCleanup(thirdFrontKey);
  const cleanupResult = await cleanupReplacedIdCardFiles();
  assert.ok(cleanupResult.deleted.includes(secondFrontKey));
  assert.ok(cleanupResult.skippedActive.includes(thirdFrontKey));
  assert.ok(cleanupResult.remaining.includes(thirdFrontKey));
  await assert.rejects(fs.access(secondFrontPath));
  assert.deepEqual(await fs.readFile(thirdFrontPath), jpeg3);
  assert.ok(!(await readCleanupQueue()).includes(secondFrontKey));
  assert.ok((await readCleanupQueue()).includes(thirdFrontKey));

  // Remove the test active key from the shared cleanup queue after verifying retention
  await removeKeysFromCleanupQueue([thirdFrontKey]);
});

test("PUT keeps saleUserId when omitted and validates it when sent", async () => {
  const saleBody = (extra: Record<string, unknown> = {}) => workerBody(companyA, extra);
  const stored = async () =>
    lower(
      (await select("SELECT sale_user_id FROM dbo.worker_profiles WHERE id = :id", { id: workerA }))[0].sale_user_id
    );

  // workerA already has sale_user_id = ids.sale from creation; omitting saleUserId on PUT keeps ids.sale
  assert.equal(await stored(), ids.sale);
  assert.equal((await api("PUT", `/api/workers/${workerA}`, tokens.sale, saleBody())).status, 200);
  assert.equal(await stored(), ids.sale);

  // Reassign from Sale 1 to Sale 2 by Admin: Sale 1 immediately loses access (403), Sale 2 immediately gains access (200).
  assert.equal((await api("PUT", `/api/workers/${workerA}`, adminToken, saleBody({ saleUserId: ids.sale2 }))).status, 200);
  assert.equal(await stored(), ids.sale2);
  assert.equal((await api("GET", `/api/workers/${workerA}`, tokens.sale)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${workerA}`, tokens.sale2, saleBody())).status, 200);
  assert.equal(await stored(), ids.sale2);

  assert.equal((await api("PUT", `/api/workers/${workerA}`, adminToken, saleBody({ saleUserId: ids.nvvp }))).status, 400);
  assert.equal(await stored(), ids.sale2);

  assert.equal((await api("PUT", `/api/workers/${workerA}`, adminToken, saleBody({ saleUserId: null }))).status, 200);
  assert.equal(await stored(), "null");
});

test("a disabled sale and a soft-deleted sale cannot be assigned", async () => {
  assert.equal((await setStatus("sale", "disabled")).status, 200);
  assert.equal((await api("GET", "/api/auth/me", tokens.sale)).status, 403);
  const disabled = await api("PUT", `/api/workers/${workerA}`, adminToken, workerBody(companyA, { saleUserId: ids.sale }));
  assert.equal(disabled.status, 400);
});

test("deleting an account is a soft delete that keeps profiles, companies and history", async () => {
  const before = await select("SELECT COUNT(*) AS n FROM dbo.worker_profiles WHERE created_by = :id", { id: ids.sale });
  assert.equal((await api("DELETE", `/api/admin/users/${ids.sale}`, adminToken)).status, 200);

  const row = await userRow("sale");
  assert.ok(row, "row must still exist");
  assert.ok(row.deleted_at);
  assert.equal(row.status, "disabled");
  const after = await select("SELECT COUNT(*) AS n FROM dbo.worker_profiles WHERE created_by = :id", { id: ids.sale });
  assert.equal(Number(after[0].n), Number(before[0].n));
  assert.ok(Number(after[0].n) >= 1);
  assert.equal((await select("SELECT id FROM dbo.companies WHERE id = :id", { id: companyA })).length, 1);

  assert.equal((await api("GET", "/api/auth/me", tokens.sale)).status, 401);
  const deleted = await api("PUT", `/api/workers/${workerA}`, adminToken, workerBody(companyA, { saleUserId: ids.sale }));
  assert.equal(deleted.status, 400);
});

test("the last admin cannot lock, delete or demote themselves", async () => {
  assert.ok((await api("PATCH", `/api/admin/users/${adminId}/role`, adminToken, { role: "nvvp" })).status >= 400);
  assert.ok((await api("PATCH", `/api/admin/users/${adminId}/status`, adminToken, { status: "disabled" })).status >= 400);
  assert.ok((await api("DELETE", `/api/admin/users/${adminId}`, adminToken)).status >= 400);
  const admin = await userRow("admin");
  assert.equal(admin.role, "admin");
  assert.equal(admin.status, "approved");
  assert.equal(admin.deleted_at, null);
});

test("audit log records administrative actions without sensitive values", async () => {
  const response = await api("GET", "/api/admin/audit-logs", adminToken);
  assert.equal(response.status, 200);

  const rows = await select(
    `SELECT action, details FROM dbo.audit_logs
     WHERE actor_user_id = :admin OR target_user_id IN (SELECT id FROM dbo.users WHERE email LIKE :pattern)`,
    { admin: adminId, pattern: emailPattern }
  );
  const actions = new Set(rows.map((row) => String(row.action)));
  for (const expected of [
    "account_approved",
    "account_rejected",
    "account_disabled",
    "account_deleted",
    "role_changed",
    "worker_list_granted",
    "worker_list_revoked",
  ]) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }
  assert.ok(!actions.has("company_assigned"), "company assignment no longer exists");

  const blob = JSON.stringify(rows) + response.text;
  assert.doesNotMatch(blob, /password|\$2[aby]\$/i);
  for (const secret of [...nationalIds, ...bankNumbers]) assert.ok(!blob.includes(secret));
});

test("forged, expired, malformed and unsigned tokens are rejected with 401", async () => {
  const claims = { email: email("nvvp") };
  const options = { subject: ids.nvvp, issuer: "worker-management", audience: "worker-management-web" } as const;
  const forged = jwt.sign(claims, "x".repeat(40), { ...options, expiresIn: "1h" });
  const expired = jwt.sign(claims, process.env.JWT_SECRET!, { ...options, expiresIn: -60 });
  const wrongAudience = jwt.sign(claims, process.env.JWT_SECRET!, { subject: ids.nvvp, issuer: "worker-management", audience: "other", expiresIn: "1h" });
  const unsigned = jwt.sign(claims, "", { ...options, algorithm: "none" as never });
  for (const token of [forged, expired, wrongAudience, unsigned, "not-a-token"]) {
    assert.equal((await api("GET", "/api/auth/me", token)).status, 401);
  }
  assert.equal((await api("GET", "/api/admin/users", forged)).status, 401);
  assert.equal((await api("GET", "/api/auth/me")).status, 401);
});

test("a role change applies on the next request with the same token and never approves by itself", async () => {
  const me = async () => (await api("GET", "/api/auth/me", tokens.nvvp)).json.user as { role: string; status: string };
  assert.equal((await me()).role, "nvvp");

  assert.equal((await api("PUT", `/api/admin/users/${ids.nvvp}/worker-list-grant`, adminToken)).status, 200);
  assert.equal((await api("GET", "/api/workers", tokens.nvvp)).status, 200);

  // nvvp -> sale: the account is now a Sale and can list its own (empty) scope and create workers.
  assert.equal((await api("PATCH", `/api/admin/users/${ids.nvvp}/role`, adminToken, { role: "sale" })).status, 200);
  assert.equal((await me()).role, "sale");
  assert.equal((await api("POST", "/api/workers", tokens.nvvp, workerBody())).status, 201);

  // sale -> nvvp: the grant was revoked when the role changed and is never silently restored.
  assert.equal((await api("PATCH", `/api/admin/users/${ids.nvvp}/role`, adminToken, { role: "nvvp" })).status, 200);
  assert.equal((await me()).role, "nvvp");
  assert.equal((await api("GET", "/api/workers?scope=all", tokens.nvvp)).status, 403);
  assert.equal((await api("GET", "/api/workers?scope=mine", tokens.nvvp)).status, 200);
  assert.equal((await api("DELETE", `/api/admin/users/${ids.nvvp}/worker-list-grant`, adminToken)).status, 404);

  // Locking the account cuts off the same token.
  assert.equal((await setStatus("nvvp", "disabled")).status, 200);
  assert.equal((await api("GET", "/api/auth/me", tokens.nvvp)).status, 403);
});

test("PUT and DELETE /api/companies/:id reject invalid UUIDs with 400 instead of 500", async () => {
  const { remove, update } = await import("../controllers/company-controller.js");
  await assert.rejects(
    () => update({ params: { id: "not-a-uuid" }, body: { name: "Test", district: "Bien Hoa" } } as never, {} as never),
    { statusCode: 400, message: "Mã công ty trên đường dẫn không hợp lệ." }
  );
  await assert.rejects(
    () => remove({ params: { id: "not-a-uuid" } } as never, {} as never),
    { statusCode: 400, message: "Mã công ty trên đường dẫn không hợp lệ." }
  );

  const putBad = await api("PUT", "/api/companies/not-a-uuid", adminToken, { name: "Test", district: "Bien Hoa" });
  assert.equal(putBad.status, 400);
  assert.equal(putBad.json.message, "Mã công ty trên đường dẫn không hợp lệ.");
});
