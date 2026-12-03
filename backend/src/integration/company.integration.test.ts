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
import { assertTestDatabase, TEST_DATABASE } from "./test-db-guard.js";

const run = randomBytes(4).toString("hex");
const email = (tag: string) => `compitest-${tag}-${run}@example.test`;
const emailPattern = `compitest-%-${run}@example.test`;
const password = `Pw-${randomUUID()}`;

let baseUrl = "";
let server: ReturnType<typeof app.listen>;
let workerCompanyId = "";
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const createdCompanyIds: string[] = [];

const lower = (value: unknown) => String(value).toLowerCase();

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
  return { status: response.status, json, text, headers: response.headers };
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
    ["nvvp", "nvvp"],
  ] as const) {
    await execute(
      `INSERT INTO dbo.users (full_name, email, password_hash, role, status, status_changed_at)
       VALUES (:name, :email, :hash, :role, 'approved', SYSUTCDATETIME())`,
      { name: `COMP ITEST ${tag}`, email: email(tag), hash, role }
    );
    const [row] = await select("SELECT id FROM dbo.users WHERE email = :email", { email: email(tag) });
    ids[tag] = lower(row.id);
    tokens[tag] = signAccessToken({ id: ids[tag], email: email(tag) });
  }

  const [comp] = await select(
    "INSERT INTO dbo.companies (name, district) OUTPUT INSERTED.id VALUES (:name, N'KCN WorkerRef')",
    { name: `COMP-ITEST-REF-${run}` }
  );
  workerCompanyId = lower(comp.id);
  createdCompanyIds.push(workerCompanyId);

  await execute(
    `INSERT INTO dbo.worker_profiles (full_name, date_of_birth, phone, gender, company_id, created_by)
     VALUES (:fullName, '1996-06-15', '0901122334', 'male', :companyId, :createdBy)`,
    { fullName: `COMP Worker ${run}`, companyId: workerCompanyId, createdBy: ids.admin }
  );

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
    await execute(`DELETE FROM dbo.audit_logs WHERE actor_user_id IN ${scope} OR target_user_id IN ${scope}`, {
      pattern: emailPattern,
    });
    await execute("DELETE FROM dbo.worker_profiles WHERE company_id = :companyId", { companyId: workerCompanyId });
    for (const cid of createdCompanyIds) {
      await execute("DELETE FROM dbo.audit_logs WHERE company_id = :cid", { cid });
      await execute("DELETE FROM dbo.companies WHERE id = :cid", { cid });
    }
    await execute("DELETE FROM dbo.users WHERE email LIKE :pattern", { pattern: emailPattern });
  } finally {
    await sequelize.close();
  }
});

test("Page 7 companies: Cache-Control, role matrix, optional null normalization, LIKE wildcard escaping, and 409 FK delete protection", async () => {
  // 1. Anonymous blocked (401); Admin/Sale/NVVP can GET /api/companies with Cache-Control: private, no-store
  assert.equal((await api("GET", "/api/companies")).status, 401);
  for (const token of [tokens.admin, tokens.sale, tokens.nvvp]) {
    const res = await api("GET", "/api/companies?page=1&pageSize=100", token);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }

  // 2. Sale and NVVP cannot create, update, or delete companies (403)
  const deniedBody = { name: `P7-Denied-${run}`, district: "KCN Test" };
  for (const token of [tokens.sale, tokens.nvvp]) {
    assert.equal((await api("POST", "/api/companies", token, deniedBody)).status, 403);
    assert.equal((await api("PUT", `/api/companies/${workerCompanyId}`, token, deniedBody)).status, 403);
    assert.equal((await api("DELETE", `/api/companies/${workerCompanyId}`, token)).status, 403);
  }

  // 3. Create with blank/whitespace optional fields normalizes to SQL NULL (never empty string)
  const createRes = await api("POST", "/api/companies", tokens.admin, {
    name: `  P7-BlankOpt-${run}  `,
    district: "  KCN Amata  ",
    address: "   ",
    contactName: "",
    contactPhone: "  ",
  });
  assert.equal(createRes.status, 201);
  const createdCompany = createRes.json.company as {
    id: string;
    name: string;
    district: string;
    address: string | null;
    contactName: string | null;
    contactPhone: string | null;
  };
  const blankOptId = lower(createdCompany.id);
  createdCompanyIds.push(blankOptId);
  assert.equal(createdCompany.name, `P7-BlankOpt-${run}`);
  assert.equal(createdCompany.district, "KCN Amata");
  assert.equal(createdCompany.address, null);
  assert.equal(createdCompany.contactName, null);
  assert.equal(createdCompany.contactPhone, null);

  const [dbBlankRow] = await select(
    "SELECT address, contact_name, contact_phone FROM dbo.companies WHERE id = :id",
    { id: blankOptId }
  );
  assert.equal(dbBlankRow.address, null);
  assert.equal(dbBlankRow.contact_name, null);
  assert.equal(dbBlankRow.contact_phone, null);

  // 4. Update with real values, then clear optional fields via whitespace -> normalized back to NULL
  const updateFilled = await api("PUT", `/api/companies/${blankOptId}`, tokens.admin, {
    name: `P7-BlankOpt-${run}`,
    district: "KCN VSIP",
    address: "Số 1 Đại lộ Độc Lập",
    contactName: "Chị Lan",
    contactPhone: "0901234567",
  });
  assert.equal(updateFilled.status, 200);
  const updatedFilled = updateFilled.json.company as {
    address: string | null;
    contactName: string | null;
    contactPhone: string | null;
  };
  assert.equal(updatedFilled.address, "Số 1 Đại lộ Độc Lập");
  assert.equal(updatedFilled.contactName, "Chị Lan");
  assert.equal(updatedFilled.contactPhone, "0901234567");

  const updateCleared = await api("PUT", `/api/companies/${blankOptId}`, tokens.admin, {
    name: `P7-BlankOpt-${run}`,
    district: "KCN VSIP",
    address: "   ",
    contactName: "",
    contactPhone: "   ",
  });
  assert.equal(updateCleared.status, 200);
  const [dbClearedRow] = await select(
    "SELECT address, contact_name, contact_phone FROM dbo.companies WHERE id = :id",
    { id: blankOptId }
  );
  assert.equal(dbClearedRow.address, null);
  assert.equal(dbClearedRow.contact_name, null);
  assert.equal(dbClearedRow.contact_phone, null);

  // 5. SQL Server LIKE wildcard escaping for %, _, [
  const wildName = `P7-Wild_100%[A]-${run}`;
  const decoyName = `P7-WildX100ZZZ-${run}`;
  const wildCreate = await api("POST", "/api/companies", tokens.admin, {
    name: wildName,
    district: "KCN Wild_Test",
    contactName: "Anh %_Wild",
  });
  assert.equal(wildCreate.status, 201);
  const wildId = lower((wildCreate.json.company as { id: string }).id);
  createdCompanyIds.push(wildId);

  const decoyCreate = await api("POST", "/api/companies", tokens.admin, {
    name: decoyName,
    district: "KCN WildXTest",
    contactName: "Anh XWild",
  });
  assert.equal(decoyCreate.status, 201);
  const decoyId = lower((decoyCreate.json.company as { id: string }).id);
  createdCompanyIds.push(decoyId);

  const searchExactWild = await api(
    "GET",
    `/api/companies?page=1&pageSize=100&search=${encodeURIComponent(`Wild_100%[A]-${run}`)}`,
    tokens.admin
  );
  assert.equal(searchExactWild.status, 200);
  const wildItems = searchExactWild.json.items as { id: string; name: string }[];
  assert.equal(wildItems.some((c) => c.id === wildId), true, "escaped wildcard search must find literal wildcard company");
  assert.equal(wildItems.some((c) => c.id === decoyId), false, "escaped wildcard search must NOT match decoy company");

  const searchPercentOnly = await api(
    "GET",
    `/api/companies?page=1&pageSize=100&search=${encodeURIComponent("%")}`,
    tokens.admin
  );
  assert.equal(searchPercentOnly.status, 200);
  const percentItems = searchPercentOnly.json.items as { id: string }[];
  assert.equal(percentItems.some((c) => c.id === wildId), true);
  assert.equal(percentItems.some((c) => c.id === decoyId), false, "searching literal '%' must NOT act as wildcard");

  // 6. DELETE unused company succeeds (204)
  assert.equal((await api("DELETE", `/api/companies/${decoyId}`, tokens.admin)).status, 204);

  // 7. DELETE company referenced by worker_profiles returns 409 (never 500)
  assert.equal((await api("DELETE", `/api/companies/${workerCompanyId}`, tokens.admin)).status, 409);

  // 8. DELETE company referenced ONLY by audit_logs (FK_audit_company) returns 409 (never 500)
  await execute(
    `INSERT INTO dbo.audit_logs (actor_user_id, action, company_id, details) VALUES (:actor, 'account_approved', :companyId, N'{"check":"page7"}')`,
    { actor: ids.admin, companyId: wildId }
  );
  assert.equal(
    (await api("DELETE", `/api/companies/${wildId}`, tokens.admin)).status,
    409,
    "company referenced by audit_logs must return 409, not 500"
  );

  // 9. Unused blankOptId deletes cleanly (204)
  assert.equal((await api("DELETE", `/api/companies/${blankOptId}`, tokens.admin)).status, 204);
});

