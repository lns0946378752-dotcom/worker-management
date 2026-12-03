import "./test-db-guard.js";

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import bcrypt from "bcryptjs";

import app from "../app.js";
import { sequelize } from "../models/index.js";
import { ensureSchemaReady, execute, select } from "../services/access-repository.js";
import { signAccessToken } from "../utils/access-token.js";
import { removeIdCardFileQuietly } from "../utils/id-card-storage.js";
import { getVietnamDateUtcBounds, getVietnamTodayDateString } from "../utils/vietnam-date.js";
import { assertTestDatabase, TEST_DATABASE } from "./test-db-guard.js";

const run = randomBytes(4).toString("hex");
const email = (tag: string) => `nvvpitest-${tag}-${run}@example.test`;
const emailPattern = `nvvpitest-%-${run}@example.test`;
const companyName = `NVVP-ITEST-${run}`;
const password = `Pw-${randomUUID()}`;

let baseUrl = "";
let server: ReturnType<typeof app.listen>;
let companyId = "";
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

const lower = (value: unknown) => String(value).toLowerCase();
const digits = (length: number) => Array.from({ length }, () => Math.floor(Math.random() * 10)).join("");

function workerBody(extra: Record<string, unknown> = {}) {
  return {
    fullName: `NVVP Worker ${run}`,
    dateOfBirth: "1996-06-15",
    phone: `09${digits(8)}`,
    gender: "male" as const,
    companyId,
    ...extra,
  };
}

async function api(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status: response.status, json, text };
}

async function uploadMultipart(path: string, token: string, bytes: Buffer, mime: string, name: string) {
  const boundary = "----NvvpItestBoundary12345";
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
  return { status: res.status };
}

before(async () => {
  assert.equal(sequelize.config.database, TEST_DATABASE);
  await assertTestDatabase((sql) => select(sql));
  await sequelize.authenticate();
  await ensureSchemaReady();

  const hash = await bcrypt.hash(password, 6);
  for (const [tag, role] of [
    ["admin", "admin"],
    ["sale", "sale"],
    ["nvvpA", "nvvp"],
    ["nvvpB", "nvvp"],
  ] as const) {
    await execute(
      `INSERT INTO dbo.users (full_name, email, password_hash, role, status, status_changed_at)
       VALUES (:name, :email, :hash, :role, 'approved', SYSUTCDATETIME())`,
      { name: `ITEST ${tag}`, email: email(tag), hash, role }
    );
    const [row] = await select("SELECT id FROM dbo.users WHERE email = :email", { email: email(tag) });
    ids[tag] = lower(row.id);
    tokens[tag] = signAccessToken({ id: ids[tag], email: email(tag) });
  }

  const [comp] = await select(
    "INSERT INTO dbo.companies (name, district) OUTPUT INSERTED.id VALUES (:name, N'ITEST')",
    { name: companyName }
  );
  companyId = lower(comp.id);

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
    const workerScope = `(SELECT id FROM dbo.worker_profiles WHERE created_by IN ${scope} OR company_id = :companyId)`;
    const r = { pattern: emailPattern, companyId };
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
    await execute(`DELETE FROM dbo.worker_profiles WHERE id IN ${workerScope}`, r);
    await execute("DELETE FROM dbo.companies WHERE id = :companyId", { companyId });
    await execute("UPDATE dbo.users SET approved_by = NULL WHERE email LIKE :pattern", { pattern: emailPattern });
    await execute("DELETE FROM dbo.users WHERE email LIKE :pattern", { pattern: emailPattern });
  } finally {
    await sequelize.close();
  }
});

let workerNvvpA = "";
let workerNvvpB = "";

test("ungranted NVVP A and B each create, view, edit, and upload ID cards strictly within own nvvp_user_id scope", async () => {
  // NVVP A creates profile -> nvvp_user_id = nvvpA, sale_user_id = NULL, created_by = nvvpA
  const createdA = await api("POST", "/api/workers", tokens.nvvpA, workerBody({ fullName: `Worker NvvpA ${run}`, saleUserId: ids.sale }));
  assert.equal(createdA.status, 201);
  workerNvvpA = String(createdA.json.id);
  const [rowA] = await select("SELECT sale_user_id, nvvp_user_id, created_by FROM dbo.worker_profiles WHERE id = :id", { id: workerNvvpA });
  assert.equal(rowA.sale_user_id, null);
  assert.equal(lower(rowA.nvvp_user_id), ids.nvvpA);
  assert.equal(lower(rowA.created_by), ids.nvvpA);

  // NVVP B creates profile with explicit own nvvpUserId -> allowed (201), while trying to assign to NVVP A is refused (403)
  assert.equal((await api("POST", "/api/workers", tokens.nvvpB, workerBody({ nvvpUserId: ids.nvvpA }))).status, 403);
  const createdB = await api("POST", "/api/workers", tokens.nvvpB, workerBody({ fullName: `Worker NvvpB ${run}`, nvvpUserId: ids.nvvpB }));
  assert.equal(createdB.status, 201);
  workerNvvpB = String(createdB.json.id);
  const detailB = await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpB);
  assert.equal(detailB.status, 200);
  assert.equal(detailB.json.nvvpUserId, ids.nvvpB);
  assert.equal(detailB.json.nvvpFullName, "ITEST nvvpB");
  assert.equal(detailB.json.nvvpEmail, email("nvvpB"));

  // Personal list isolation & global list 403
  const listA = await api("GET", `/api/workers?scope=mine&search=${encodeURIComponent(run)}`, tokens.nvvpA);
  assert.equal(listA.status, 200);
  assert.deepEqual((listA.json.items as { id: string }[]).map((i) => i.id), [workerNvvpA]);
  assert.equal((await api("GET", "/api/workers?scope=all", tokens.nvvpA)).status, 403);

  // NVVP A cannot view/edit/upload ID card on NVVP B's profile; can on own profile
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpA)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.nvvpA, workerBody())).status, 403);
  assert.equal((await api("GET", `/api/workers/${workerNvvpA}`, tokens.nvvpA)).status, 200);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpA}`, tokens.nvvpA, workerBody({ fullName: `Worker NvvpA Edited ${run}` }))).status, 200);
  assert.equal((await api("DELETE", `/api/workers/${workerNvvpA}`, tokens.nvvpA)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpA}`, tokens.nvvpA, workerBody({ nvvpUserId: ids.nvvpB }))).status, 403);

  // ID-card upload/view scoped to personal profile
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0x02]);
  assert.equal((await uploadMultipart(`/api/workers/${workerNvvpA}/id-card/front`, tokens.nvvpA, jpeg, "image/jpeg", "a.jpg")).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerNvvpA}/id-cards`, tokens.nvvpA)).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerNvvpA}/id-card/front`, tokens.nvvpB)).status, 403);
  assert.equal((await uploadMultipart(`/api/workers/${workerNvvpB}/id-card/front`, tokens.nvvpA, jpeg, "image/jpeg", "b.jpg")).status, 403);
});

test("granted NVVP A accesses global list, edits NVVP B's worker without wiping nvvp_user_id on null saleUserId, transfers to Sale (clearing nvvp_user_id), and still cannot delete or change nvvpUserId", async () => {
  assert.equal((await api("PUT", `/api/admin/users/${ids.nvvpA}/worker-list-grant`, tokens.admin)).status, 200);

  // Global list returns both profiles; personal list returns only NVVP A's profile
  const globalList = await api("GET", `/api/workers?scope=all&search=${encodeURIComponent(run)}`, tokens.nvvpA);
  assert.equal(globalList.status, 200);
  const globalIds = new Set((globalList.json.items as { id: string }[]).map((i) => i.id));
  assert.ok(globalIds.has(workerNvvpA));
  assert.ok(globalIds.has(workerNvvpB));

  const personalList = await api("GET", `/api/workers?scope=mine&search=${encodeURIComponent(run)}`, tokens.nvvpA);
  assert.equal(personalList.status, 200);
  assert.deepEqual((personalList.json.items as { id: string }[]).map((i) => i.id), [workerNvvpA]);

  // Granted NVVP A edits NVVP B's worker with saleUserId: null -> nvvp_user_id stays NVVP B!
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.nvvpA, workerBody({ fullName: `Worker NvvpB PhoneFix ${run}`, saleUserId: null }))).status, 200);
  const [afterFix] = await select("SELECT sale_user_id, nvvp_user_id FROM dbo.worker_profiles WHERE id = :id", { id: workerNvvpB });
  assert.equal(afterFix.sale_user_id, null);
  assert.equal(lower(afterFix.nvvp_user_id), ids.nvvpB);

  // Granted NVVP A cannot delete or set nvvpUserId
  assert.equal((await api("DELETE", `/api/workers/${workerNvvpB}`, tokens.nvvpA)).status, 403);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.nvvpA, workerBody({ nvvpUserId: ids.nvvpA }))).status, 403);

  // Granted NVVP A transfers NVVP B's worker to Sale -> sale_user_id = Sale, nvvp_user_id = NULL; NVVP B loses personal access immediately; Sale gains access
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.nvvpA, workerBody({ saleUserId: ids.sale }))).status, 200);
  const [afterTransfer] = await select("SELECT sale_user_id, nvvp_user_id, created_by FROM dbo.worker_profiles WHERE id = :id", { id: workerNvvpB });
  assert.equal(lower(afterTransfer.sale_user_id), ids.sale);
  assert.equal(afterTransfer.nvvp_user_id, null);
  assert.equal(lower(afterTransfer.created_by), ids.nvvpB, "created_by must never change on transfer");

  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpB)).status, 403);
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.sale)).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpA)).status, 200);

  // Revoking NVVP A's grant immediately blocks scope=all & workerNvvpB, while personal scope=mine & workerNvvpA keep working
  assert.equal((await api("DELETE", `/api/admin/users/${ids.nvvpA}/worker-list-grant`, tokens.admin)).status, 200);
  assert.equal((await api("GET", "/api/workers?scope=all", tokens.nvvpA)).status, 403);
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpA)).status, 403);
  assert.equal((await api("GET", `/api/workers?scope=mine&search=${encodeURIComponent(run)}`, tokens.nvvpA)).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerNvvpA}`, tokens.nvvpA)).status, 200);
});

test("Admin transfers NVVP A -> NVVP B, Sale -> NVVP, NVVP -> Sale, clears both, rejects dual owner (400), and DB enforces CK_worker_profiles_single_owner", async () => {
  // /api/workers/nvvps is Admin-only and returns all approved non-deleted NVVP accounts
  const nvvpList = await api("GET", "/api/workers/nvvps", tokens.admin);
  assert.equal(nvvpList.status, 200);
  const nvvpItems = nvvpList.json.items as { id: string; fullName: string; email: string }[];
  assert.ok(nvvpItems.some((n) => n.id === ids.nvvpA && n.email === email("nvvpA")));
  assert.ok(nvvpItems.some((n) => n.id === ids.nvvpB && n.email === email("nvvpB")));
  assert.ok(!nvvpItems.some((n) => n.id === ids.sale || n.id === ids.admin));
  assert.equal((await api("GET", "/api/workers/nvvps", tokens.nvvpA)).status, 403);
  assert.equal((await api("GET", "/api/workers/nvvps", tokens.sale)).status, 403);

  // Admin creates a new worker directly assigned to NVVP B (mirroring WorkerForm payload: saleUserId=null, nvvpUserId=nvvpB)
  const adminCreatedForNvvp = await api(
    "POST",
    "/api/workers",
    tokens.admin,
    workerBody({ fullName: `Admin Assigned NVVP B ${run}`, saleUserId: null, nvvpUserId: ids.nvvpB })
  );
  assert.equal(adminCreatedForNvvp.status, 201);
  const adminCreatedNvvpWorkerId = String(adminCreatedForNvvp.json.id);
  const [adminCreatedRow] = await select(
    "SELECT sale_user_id, nvvp_user_id, created_by FROM dbo.worker_profiles WHERE id = :id",
    { id: adminCreatedNvvpWorkerId }
  );
  assert.equal(adminCreatedRow.sale_user_id, null);
  assert.equal(lower(adminCreatedRow.nvvp_user_id), ids.nvvpB);
  assert.equal(lower(adminCreatedRow.created_by), ids.admin);
  assert.equal((await api("GET", `/api/workers/${adminCreatedNvvpWorkerId}`, tokens.nvvpB)).status, 200);
  assert.equal((await api("GET", `/api/workers/${adminCreatedNvvpWorkerId}`, tokens.nvvpA)).status, 403);
  assert.equal((await api("DELETE", `/api/workers/${adminCreatedNvvpWorkerId}`, tokens.admin)).status, 200);

  // Admin creates an unassigned worker (saleUserId=null, nvvpUserId=null) -> both columns NULL in DB
  const adminCreatedUnassigned = await api(
    "POST",
    "/api/workers",
    tokens.admin,
    workerBody({ fullName: `Admin Unassigned ${run}`, saleUserId: null, nvvpUserId: null })
  );
  assert.equal(adminCreatedUnassigned.status, 201);
  const unassignedId = String(adminCreatedUnassigned.json.id);
  const [unassignedRow] = await select(
    "SELECT sale_user_id, nvvp_user_id FROM dbo.worker_profiles WHERE id = :id",
    { id: unassignedId }
  );
  assert.equal(unassignedRow.sale_user_id, null);
  assert.equal(unassignedRow.nvvp_user_id, null);
  assert.equal((await api("DELETE", `/api/workers/${unassignedId}`, tokens.admin)).status, 200);

  // Backend verifies real DB role (never trusts frontend role): NVVP id in saleUserId -> 400; Sale id in nvvpUserId -> 400 (POST and PUT)
  assert.equal((await api("POST", "/api/workers", tokens.admin, workerBody({ saleUserId: ids.nvvpA, nvvpUserId: null }))).status, 400);
  assert.equal((await api("POST", "/api/workers", tokens.admin, workerBody({ saleUserId: null, nvvpUserId: ids.sale }))).status, 400);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpA}`, tokens.admin, workerBody({ saleUserId: ids.nvvpA, nvvpUserId: null }))).status, 400);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpA}`, tokens.admin, workerBody({ saleUserId: null, nvvpUserId: ids.sale }))).status, 400);

  // Sale cannot change assignee when editing own profile (nvvpUserId -> 403; saleUserId -> ignored)
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.sale, workerBody({ nvvpUserId: ids.nvvpA }))).status, 403);
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.sale, workerBody({ saleUserId: null }))).status, 200);
  const [saleStillOwner] = await select("SELECT sale_user_id, nvvp_user_id FROM dbo.worker_profiles WHERE id = :id", { id: workerNvvpB });
  assert.equal(lower(saleStillOwner.sale_user_id), ids.sale);
  assert.equal(saleStillOwner.nvvp_user_id, null);

  // Dual owner rejected with 400
  const dual = await api("PUT", `/api/workers/${workerNvvpA}`, tokens.admin, workerBody({ saleUserId: ids.sale, nvvpUserId: ids.nvvpB }));
  assert.equal(dual.status, 400);

  // Admin transfers workerNvvpA from NVVP A -> NVVP B
  assert.equal((await api("PUT", `/api/workers/${workerNvvpA}`, tokens.admin, workerBody({ nvvpUserId: ids.nvvpB }))).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerNvvpA}`, tokens.nvvpA)).status, 403);
  assert.equal((await api("GET", `/api/workers/${workerNvvpA}`, tokens.nvvpB)).status, 200);

  // Admin transfers workerNvvpB from Sale -> NVVP A (clears sale_user_id)
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.admin, workerBody({ nvvpUserId: ids.nvvpA }))).status, 200);
  const [saleToNvvp] = await select("SELECT sale_user_id, nvvp_user_id FROM dbo.worker_profiles WHERE id = :id", { id: workerNvvpB });
  assert.equal(saleToNvvp.sale_user_id, null);
  assert.equal(lower(saleToNvvp.nvvp_user_id), ids.nvvpA);
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.sale)).status, 403);
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpA)).status, 200);

  // Admin clears both owners -> neither NVVP A nor Sale can access
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.admin, workerBody({ saleUserId: null, nvvpUserId: null }))).status, 200);
  assert.equal((await api("GET", `/api/workers/${workerNvvpB}`, tokens.nvvpA)).status, 403);

  // Direct SQL check verifies DB constraint CK_worker_profiles_single_owner blocks dual ownership
  await assert.rejects(
    execute("UPDATE dbo.worker_profiles SET sale_user_id = :saleId, nvvp_user_id = :nvvpId WHERE id = :id", {
      saleId: ids.sale,
      nvvpId: ids.nvvpA,
      id: workerNvvpB,
    }),
    /CK_worker_profiles_single_owner/
  );
});

test("GET /api/workers/assignees lists both Sale and NVVP accounts and global list filters accurately by saleUserId or nvvpUserId", async () => {
  // Re-grant NVVP A to verify granted NVVP global filter alongside Admin
  assert.equal((await api("PUT", `/api/admin/users/${ids.nvvpA}/worker-list-grant`, tokens.admin)).status, 200);

  // Assign workerNvvpB to Sale (workerNvvpA currently belongs to NVVP B from previous test), create one for NVVP A, and one unassigned
  assert.equal((await api("PUT", `/api/workers/${workerNvvpB}`, tokens.admin, workerBody({ saleUserId: ids.sale }))).status, 200);
  const createdForNvvpA = await api("POST", "/api/workers", tokens.nvvpA, workerBody({ fullName: `Filter NvvpA ${run}` }));
  assert.equal(createdForNvvpA.status, 201);
  const workerOwnedByNvvpA = String(createdForNvvpA.json.id);
  const createdUnassigned = await api(
    "POST",
    "/api/workers",
    tokens.admin,
    workerBody({ fullName: `Filter Unassigned ${run}`, saleUserId: null, nvvpUserId: null })
  );
  assert.equal(createdUnassigned.status, 201);
  const workerUnassigned = String(createdUnassigned.json.id);

  // /api/workers/assignees returns both approved Sale and NVVP accounts (and excludes Admin), allowed for Admin & granted NVVP, refused for Sale & ungranted NVVP B
  assert.equal((await api("GET", "/api/workers/assignees", tokens.sale)).status, 403);
  assert.equal((await api("GET", "/api/workers/assignees", tokens.nvvpB)).status, 403);
  assert.equal((await api("GET", `/api/workers?scope=all&unassigned=true`, tokens.sale)).status, 403);
  assert.equal((await api("GET", `/api/workers?scope=all&unassigned=true`, tokens.nvvpB)).status, 403);

  for (const token of [tokens.admin, tokens.nvvpA]) {
    const assigneesRes = await api("GET", "/api/workers/assignees", token);
    assert.equal(assigneesRes.status, 200);
    const items = assigneesRes.json.items as { id: string; role: string }[];
    assert.ok(items.some((u) => u.id === ids.sale && u.role === "sale"), "must include approved sale account");
    assert.ok(items.some((u) => u.id === ids.nvvpA && u.role === "nvvp"), "must include approved nvvpA account");
    assert.ok(items.some((u) => u.id === ids.nvvpB && u.role === "nvvp"), "must include approved nvvpB account");
    assert.ok(!items.some((u) => u.id === ids.admin), "must not include admin account");

    // Filter global list by NVVP A -> only workerOwnedByNvvpA
    const byNvvpA = await api("GET", `/api/workers?scope=all&search=${encodeURIComponent(run)}&nvvpUserId=${ids.nvvpA}`, token);
    assert.equal(byNvvpA.status, 200);
    assert.deepEqual((byNvvpA.json.items as { id: string }[]).map((w) => w.id), [workerOwnedByNvvpA]);

    // Filter global list by NVVP B -> only workerNvvpA (transferred to NVVP B)
    const byNvvpB = await api("GET", `/api/workers?scope=all&search=${encodeURIComponent(run)}&nvvpUserId=${ids.nvvpB}`, token);
    assert.equal(byNvvpB.status, 200);
    assert.deepEqual((byNvvpB.json.items as { id: string }[]).map((w) => w.id), [workerNvvpA]);

    // Filter global list by Sale -> only workerNvvpB
    const bySale = await api("GET", `/api/workers?scope=all&search=${encodeURIComponent(run)}&saleUserId=${ids.sale}`, token);
    assert.equal(bySale.status, 200);
    assert.deepEqual((bySale.json.items as { id: string }[]).map((w) => w.id), [workerNvvpB]);

    // Filter global list by unassigned=true -> ONLY workerUnassigned (sale_user_id IS NULL AND nvvp_user_id IS NULL)
    const byUnassigned = await api("GET", `/api/workers?scope=all&search=${encodeURIComponent(run)}&unassigned=true`, token);
    assert.equal(byUnassigned.status, 200);
    assert.deepEqual((byUnassigned.json.items as { id: string }[]).map((w) => w.id), [workerUnassigned]);
  }

  // Personal scope=mine ignores nvvpUserId / saleUserId / unassigned query params and stays strictly scoped to caller
  const mineWithForeignFilter = await api(
    "GET",
    `/api/workers?scope=mine&search=${encodeURIComponent(run)}&nvvpUserId=${ids.nvvpB}&unassigned=true`,
    tokens.nvvpA
  );
  assert.equal(mineWithForeignFilter.status, 200);
  assert.deepEqual((mineWithForeignFilter.json.items as { id: string }[]).map((w) => w.id), [workerOwnedByNvvpA]);
});

test("KPI Công nhân mới hôm nay counts strictly within Vietnam UTC+7 day boundaries (00:00..23:59:59.999), matches GET /api/workers?createdDate, and combines with search, company, and assignee filters", async () => {
  const baselineOverview = await api("GET", "/api/admin/overview", tokens.admin);
  assert.equal(baselineOverview.status, 200);
  const baseWorkers = (baselineOverview.json as { workers: { total: number; newToday: number; todayDate: string } }).workers;
  assert.match(baseWorkers.todayDate, /^\d{4}-\d{2}-\d{2}$/);
  const todayDate = baseWorkers.todayDate;
  const { startUtc, endUtcExclusive } = getVietnamDateUtcBounds(todayDate);

  // Derive exact UTC+7 boundary timestamps (as UTC DATETIME2(3) strings)
  const startMs = Date.parse(`${startUtc}Z`);
  const endMs = Date.parse(`${endUtcExclusive}Z`);
  const yesterday235959999Utc = new Date(startMs - 1).toISOString().slice(0, 23); // 23:59:59.999 +07 yesterday
  const today000000000Utc = startUtc; // 00:00:00.000 +07 today
  const today235959999Utc = new Date(endMs - 1).toISOString().slice(0, 23); // 23:59:59.999 +07 today
  const tomorrow000000000Utc = endUtcExclusive; // 00:00:00.000 +07 tomorrow

  const tag = `VNDay${run}`;
  const createWithTimestamp = async (
    name: string,
    createdAtUtc: string,
    extra: { companyId?: string | null; saleUserId?: string | null; nvvpUserId?: string | null }
  ) => {
    const res = await api(
      "POST",
      "/api/workers",
      tokens.admin,
      workerBody({
        fullName: name,
        companyId: extra.companyId ?? null,
        saleUserId: extra.saleUserId ?? null,
        nvvpUserId: extra.nvvpUserId ?? null,
      })
    );
    assert.equal(res.status, 201, `failed creating ${name}: ${res.text}`);
    const workerId = String(res.json.id);
    await execute(
      "UPDATE dbo.worker_profiles SET created_at = CAST(:createdAtUtc AS DATETIME2(3)) WHERE id = :id",
      { id: workerId, createdAtUtc }
    );
    return workerId;
  };

  const idYesterday = await createWithTimestamp(`${tag} YesterdayEnd`, yesterday235959999Utc, { companyId, saleUserId: ids.sale });
  const idTodayStart = await createWithTimestamp(`${tag} TodayStart`, today000000000Utc, { companyId, saleUserId: ids.sale });
  const idTodayEnd = await createWithTimestamp(`${tag} TodayEnd`, today235959999Utc, { companyId: null, nvvpUserId: ids.nvvpA });
  const idTomorrow = await createWithTimestamp(`${tag} TomorrowStart`, tomorrow000000000Utc, { companyId, saleUserId: ids.sale });

  // 1. Dashboard overview newToday increases by exactly 2 (00:00 and 23:59:59.999 UTC+7 today; yesterday & tomorrow excluded)
  const afterOverview = await api("GET", "/api/admin/overview", tokens.admin);
  assert.equal(afterOverview.status, 200);
  const afterWorkers = (afterOverview.json as { workers: { total: number; newToday: number; todayDate: string } }).workers;
  assert.equal(afterWorkers.todayDate, todayDate);
  assert.equal(afterWorkers.newToday, baseWorkers.newToday + 2);

  // 2. GET /api/workers?createdDate={todayDate} totalItems matches Dashboard KPI count identically
  const todayListRes = await api("GET", `/api/workers?createdDate=${todayDate}&page=1&pageSize=100`, tokens.admin);
  assert.equal(todayListRes.status, 200);
  const todayList = todayListRes.json as { items: { id: string }[]; pagination: { totalItems: number } };
  assert.equal(todayList.pagination.totalItems, afterWorkers.newToday);
  const todayIds = new Set(todayList.items.map((w) => w.id));
  assert.equal(todayIds.has(idTodayStart), true, "00:00:00.000 UTC+7 must be included");
  assert.equal(todayIds.has(idTodayEnd), true, "23:59:59.999 UTC+7 must be included");
  assert.equal(todayIds.has(idYesterday), false, "23:59:59.999 UTC+7 yesterday must be excluded");
  assert.equal(todayIds.has(idTomorrow), false, "00:00:00.000 UTC+7 tomorrow must be excluded");

  // 3. Combining createdDate with search, companyId, saleUserId, and nvvpUserId filters
  const bySearch = await api("GET", `/api/workers?createdDate=${todayDate}&search=${encodeURIComponent(tag)}`, tokens.admin);
  assert.equal(bySearch.status, 200);
  assert.deepEqual(
    (bySearch.json.items as { id: string }[]).map((w) => w.id).sort(),
    [idTodayStart, idTodayEnd].sort()
  );

  const byCompanyAndSale = await api(
    "GET",
    `/api/workers?createdDate=${todayDate}&search=${encodeURIComponent(tag)}&companyId=${companyId}&saleUserId=${ids.sale}`,
    tokens.admin
  );
  assert.equal(byCompanyAndSale.status, 200);
  assert.deepEqual(
    (byCompanyAndSale.json.items as { id: string }[]).map((w) => w.id),
    [idTodayStart]
  );

  const byNvvp = await api(
    "GET",
    `/api/workers?createdDate=${todayDate}&search=${encodeURIComponent(tag)}&nvvpUserId=${ids.nvvpA}`,
    tokens.admin
  );
  assert.equal(byNvvp.status, 200);
  assert.deepEqual(
    (byNvvp.json.items as { id: string }[]).map((w) => w.id),
    [idTodayEnd]
  );

  // 4. Custom date (yesterday UTC+7) returns ONLY idYesterday; personal scopes & pagination work accurately with createdDate
  const yesterdayDate = getVietnamTodayDateString(new Date(startMs - 1));
  const byYesterday = await api(
    "GET",
    `/api/workers?createdDate=${yesterdayDate}&search=${encodeURIComponent(tag)}`,
    tokens.admin
  );
  assert.equal(byYesterday.status, 200);
  assert.deepEqual((byYesterday.json.items as { id: string }[]).map((w) => w.id), [idYesterday]);

  // Personal scope Sale + createdDate (today) -> only Sale's own today record (idTodayStart)
  const saleToday = await api(
    "GET",
    `/api/workers?createdDate=${todayDate}&search=${encodeURIComponent(tag)}`,
    tokens.sale
  );
  assert.equal(saleToday.status, 200);
  assert.deepEqual((saleToday.json.items as { id: string }[]).map((w) => w.id), [idTodayStart]);

  // Personal scope NVVP mine + createdDate (today) -> only NVVP A's own today record (idTodayEnd)
  const nvvpMineToday = await api(
    "GET",
    `/api/workers?scope=mine&createdDate=${todayDate}&search=${encodeURIComponent(tag)}`,
    tokens.nvvpA
  );
  assert.equal(nvvpMineToday.status, 200);
  assert.deepEqual((nvvpMineToday.json.items as { id: string }[]).map((w) => w.id), [idTodayEnd]);

  // Pagination combined with createdDate: 2 matches across 2 pages of pageSize=1
  const page1 = await api(
    "GET",
    `/api/workers?createdDate=${todayDate}&search=${encodeURIComponent(tag)}&page=1&pageSize=1`,
    tokens.admin
  );
  const page2 = await api(
    "GET",
    `/api/workers?createdDate=${todayDate}&search=${encodeURIComponent(tag)}&page=2&pageSize=1`,
    tokens.admin
  );
  assert.equal(page1.status, 200);
  assert.equal(page2.status, 200);
  assert.equal((page1.json.pagination as { totalItems: number; totalPages: number }).totalItems, 2);
  assert.equal((page1.json.pagination as { totalItems: number; totalPages: number }).totalPages, 2);
  assert.deepEqual(
    [...(page1.json.items as { id: string }[]), ...(page2.json.items as { id: string }[])].map((w) => w.id).sort(),
    [idTodayStart, idTodayEnd].sort()
  );

  // 5. Clearing createdDate returns all 4 records matching search tag (including yesterday & tomorrow)
  const unfilteredTag = await api("GET", `/api/workers?search=${encodeURIComponent(tag)}&pageSize=20`, tokens.admin);
  assert.equal(unfilteredTag.status, 200);
  assert.deepEqual(
    (unfilteredTag.json.items as { id: string }[]).map((w) => w.id).sort(),
    [idYesterday, idTodayStart, idTodayEnd, idTomorrow].sort()
  );

  // 6. Invalid createdDate returns 400
  assert.equal((await api("GET", "/api/workers?createdDate=2026-02-30", tokens.admin)).status, 400);
  assert.equal((await api("GET", "/api/workers?createdDate=not-a-date", tokens.admin)).status, 400);
});

test("Page 6: Admin users API separates disabled vs deleted, reactivates disabled without auto-grant, blocks deleted mutations, enforces NVVP/Sale role-grant rules and audit logs", async () => {
  // Create two fresh NVVP test accounts (cleaned up automatically by after() via emailPattern)
  const mkNvvp = async (tag: string) => {
    const hash = await bcrypt.hash(password, 4);
    await execute(
      `INSERT INTO dbo.users (full_name, email, password_hash, role, status, status_changed_at)
       VALUES (:name, :email, :hash, 'nvvp', 'approved', SYSUTCDATETIME())`,
      { name: `Page6 ${tag}`, email: email(tag), hash }
    );
    const [row] = await select("SELECT id FROM dbo.users WHERE email = :email", { email: email(tag) });
    return lower(row.id);
  };

  const disabledUserId = await mkNvvp("p6dis");
  const deletedUserId = await mkNvvp("p6del");

  // Grant disabledUserId first, then disable it (must revoke grant automatically & keep deleted_at IS NULL)
  assert.equal((await api("PUT", `/api/admin/users/${disabledUserId}/worker-list-grant`, tokens.admin)).status, 200);
  assert.equal((await api("PATCH", `/api/admin/users/${disabledUserId}/status`, tokens.admin, { status: "disabled" })).status, 200);

  // Soft-delete deletedUserId (sets deleted_at IS NOT NULL and status = 'disabled')
  assert.equal((await api("DELETE", `/api/admin/users/${deletedUserId}`, tokens.admin)).status, 200);

  // 1. GET /api/admin/users includes Cache-Control: private, no-store
  const allRes = await fetch(`${baseUrl}/api/admin/users`, {
    headers: { authorization: `Bearer ${tokens.admin}` },
  });
  assert.equal(allRes.status, 200);
  assert.equal(allRes.headers.get("cache-control"), "private, no-store");

  // 2. ?status=disabled returns ONLY disabled (deleted_at IS NULL) and NEVER soft-deleted rows
  const disabledRes = await api("GET", "/api/admin/users?status=disabled", tokens.admin);
  assert.equal(disabledRes.status, 200);
  const disabledItems = disabledRes.json.items as { id: string; deletedAt: string | null; status: string }[];
  assert.equal(disabledItems.some((u) => u.id === disabledUserId), true, "disabled user must appear in status=disabled");
  assert.equal(disabledItems.some((u) => u.id === deletedUserId), false, "soft-deleted user must NOT appear in status=disabled");
  assert.equal(disabledItems.every((u) => u.deletedAt === null && u.status === "disabled"), true);

  // 3. ?status=deleted returns ONLY soft-deleted rows (deleted_at IS NOT NULL)
  const deletedRes = await api("GET", "/api/admin/users?status=deleted", tokens.admin);
  assert.equal(deletedRes.status, 200);
  const deletedItems = deletedRes.json.items as { id: string; deletedAt: string | null }[];
  assert.equal(deletedItems.some((u) => u.id === deletedUserId), true, "soft-deleted user must appear in status=deleted");
  assert.equal(deletedItems.some((u) => u.id === disabledUserId), false, "disabled non-deleted user must NOT appear in status=deleted");
  assert.equal(deletedItems.every((u) => u.deletedAt !== null), true);

  // 4. Reactivating disabled NVVP restores status='approved', preserves role='nvvp', and does NOT auto-grant worker_list_grant
  const reactivateRes = await api("PATCH", `/api/admin/users/${disabledUserId}/status`, tokens.admin, {
    status: "approved",
    role: "nvvp",
  });
  assert.equal(reactivateRes.status, 200);
  const approvedList = await api("GET", "/api/admin/users?status=approved", tokens.admin);
  const reactivated = (approvedList.json.items as { id: string; role: string; status: string; hasWorkerListGrant: boolean }[]).find(
    (u) => u.id === disabledUserId
  );
  assert.ok(reactivated, "reactivated user must appear in status=approved");
  assert.equal(reactivated.role, "nvvp");
  assert.equal(reactivated.status, "approved");
  assert.equal(reactivated.hasWorkerListGrant, false, "reactivating disabled NVVP must NOT auto-grant worker_list_grant");

  // 5. Deleted account cannot be reactivated, role-changed, or granted
  assert.equal((await api("PATCH", `/api/admin/users/${deletedUserId}/status`, tokens.admin, { status: "approved", role: "nvvp" })).status, 409);
  assert.equal((await api("PATCH", `/api/admin/users/${deletedUserId}/role`, tokens.admin, { role: "sale" })).status, 409);
  assert.equal((await api("PUT", `/api/admin/users/${deletedUserId}/worker-list-grant`, tokens.admin)).status, 409);

  // 6. NVVP (granted) -> Sale revokes grant automatically; Sale -> NVVP does NOT auto-grant
  assert.equal((await api("PUT", `/api/admin/users/${disabledUserId}/worker-list-grant`, tokens.admin)).status, 200);
  assert.equal((await api("PATCH", `/api/admin/users/${disabledUserId}/role`, tokens.admin, { role: "sale" })).status, 200);
  assert.equal((await api("PATCH", `/api/admin/users/${disabledUserId}/role`, tokens.admin, { role: "nvvp" })).status, 200);
  const afterRoundTrip = (
    (await api("GET", "/api/admin/users?status=approved", tokens.admin)).json.items as {
      id: string;
      role: string;
      hasWorkerListGrant: boolean;
    }[]
  ).find((u) => u.id === disabledUserId);
  assert.equal(afterRoundTrip?.role, "nvvp");
  assert.equal(afterRoundTrip?.hasWorkerListGrant, false, "Sale -> NVVP must NOT auto-grant worker_list_grant");

  // 7. Admin cannot disable or delete themselves (409)
  assert.equal((await api("PATCH", `/api/admin/users/${ids.admin}/status`, tokens.admin, { status: "disabled" })).status, 409);
  assert.equal((await api("DELETE", `/api/admin/users/${ids.admin}`, tokens.admin)).status, 409);

  // 8. Audit logs captured grant, disable/revoke, approve, role_changed, and account_deleted
  const auditRows = await select(
    "SELECT action FROM dbo.audit_logs WHERE target_user_id IN (:u1, :u2)",
    { u1: disabledUserId, u2: deletedUserId }
  );
  const actions = new Set(auditRows.map((r) => String(r.action)));
  for (const expected of ["worker_list_granted", "worker_list_revoked", "account_disabled", "account_approved", "role_changed", "account_deleted"]) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }
});

