import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import express from "express";

import { currentUser } from "../controllers/auth-controller.js";
import { createAuthenticate } from "../middleware/auth-core.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { AccessState } from "../services/access-policy.js";
import { startIdCardCleanupScheduler } from "../services/worker-service.js";
import { signAccessToken } from "../utils/access-token.js";
import {
  detectImageMime,
  enqueueIdCardCleanup,
  generateStorageKey,
  getInMemoryFallbackKeys,
  processIdCardCleanupQueue,
  readCleanupQueue,
  resolveSafeStoragePath,
  tryDeleteReplacedIdCardFile,
  validateIdCardPayload,
  writeIdCardFile,
  type IdCardMimeType,
  type IdCardSide,
} from "../utils/id-card-storage.js";
import { createAdminRouter, type AdminService } from "./admin-routes.js";
import { createWorkerRouter, type WorkerService } from "./worker-routes.js";

const secret = "worker-management-test-secret-at-least-32-characters";
const originalSecret = process.env.JWT_SECRET;

const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COMPANY_A = id(901);
const COMPANY_B = id(902);
const WORKER_A = id(801);
const WORKER_B = id(802);
const ids = {
  admin: id(1),
  manager: id(2) /* leftover row with the removed role */,
  sale: id(3),
  saleB: id(7),
  nvvp: id(4),
  legacy: id(5),
  pending: id(6),
};

const accounts = new Map<string, AccessState>();
function account(userId: string, role: string, patch: Partial<AccessState> = {}) {
  accounts.set(userId, {
    id: userId,
    email: `${role}@example.test`,
    fullName: role,
    role,
    status: "approved",
    deletedAt: null,
    hasWorkerListGrant: false,
    ...patch,
  });
}

let adminCalls: string[] = [];
const adminService: AdminService = {
  overview: async () => (adminCalls.push("overview"), { workers: { total: 0, newLast30Days: 0 }, accounts: { pending: 0, active: 0 }, companies: 0 }),
  listUsers: async () => (adminCalls.push("listUsers"), []),
  listAuditLogs: async () => (adminCalls.push("listAuditLogs"), []),
  applyChange: async () => (adminCalls.push("applyChange"), { ok: true }),
  deleteAccount: async () => (adminCalls.push("deleteAccount"), { ok: true }),
  grantWorkerList: async () => (adminCalls.push("grantWorkerList"), { ok: true }),
  revokeWorkerList: async () => (adminCalls.push("revokeWorkerList"), { ok: true }),
};

let workerCalls: { name: string; args: unknown[] }[] = [];
const workerCompany = new Map<string, string | null>();
const workerSale = new Map<string, string | null>();
const workerService: WorkerService = {
  async list(scope, page, pageSize, filters) {
    workerCalls.push({ name: "list", args: [scope, page, pageSize, filters ?? {}] });
    return { items: [], total: 0 };
  },
  async listSales() {
    workerCalls.push({ name: "listSales", args: [] });
    return [{ id: ids.sale, fullName: "sale", email: "sale@example.test" }];
  },
  async getScope(workerId) {
    return workerCompany.has(workerId)
      ? { companyId: workerCompany.get(workerId)!, saleUserId: workerSale.get(workerId) ?? null }
      : null;
  },
  async getById(workerId) {
    workerCalls.push({ name: "getById", args: [workerId] });
    return { id: workerId };
  },
  async create(createdBy, input, saleUserId) {
    workerCalls.push({ name: "create", args: [createdBy, input.companyId, saleUserId] });
    return { id: WORKER_A };
  },
  async update(workerId, _input, saleUserId) {
    if (saleUserId !== undefined) workerSale.set(workerId, saleUserId);
    workerCalls.push({ name: "update", args: [workerId, saleUserId] });
  },
  async isAssignableSale(userId) {
    const target = accounts.get(userId);
    return !!target && target.role === "sale" && target.status === "approved" && !target.deletedAt;
  },
  async softDelete(workerId) {
    workerCalls.push({ name: "softDelete", args: [workerId] });
  },
  async getIdCardsStatus(workerId) {
    workerCalls.push({ name: "getIdCardsStatus", args: [workerId] });
    return {
      front: { hasImage: true, mimeType: "image/jpeg", sizeBytes: 128, uploadedAt: "2026-01-01T00:00:00.000Z" },
      back: null,
    };
  },
  async getIdCardFile(workerId, side) {
    workerCalls.push({ name: "getIdCardFile", args: [workerId, side] });
    if (side === "back") return null;
    return {
      mimeType: "image/jpeg",
      sizeBytes: 4,
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    };
  },
  async saveIdCard(
    workerId: string,
    side: IdCardSide,
    input: { buffer: Buffer; mimeType: IdCardMimeType; sizeBytes: number; sha256: string; uploadedBy: string }
  ) {
    workerCalls.push({
      name: "saveIdCard",
      args: [workerId, side, input.uploadedBy, input.mimeType, input.sizeBytes],
    });
    return {
      hasImage: true,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      uploadedAt: "2026-01-01T00:00:00.000Z",
    };
  },
};

const authenticate = createAuthenticate(async (userId) => accounts.get(userId) ?? null);
let server: Server;
let baseUrl: string;

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  app.get("/api/auth/me", authenticate, currentUser);
  app.use("/api/admin", createAdminRouter({ authenticate, service: adminService }));
  app.use("/api/workers", createWorkerRouter({ authenticate, service: workerService }));
  app.use(errorHandler);
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

beforeEach(() => {
  accounts.clear();
  adminCalls = [];
  workerCalls = [];
  workerCompany.clear();
  workerSale.clear();
  workerCompany.set(WORKER_A, COMPANY_A);
  workerCompany.set(WORKER_B, COMPANY_B);
  workerSale.set(WORKER_A, ids.sale);
  workerSale.set(WORKER_B, ids.saleB);
  account(ids.admin, "admin");
  account(ids.manager, "manager");
  account(ids.sale, "sale");
  account(ids.saleB, "sale");
  account(ids.nvvp, "nvvp");
  account(ids.legacy, "user");
  account(ids.pending, "admin", { status: "pending" });
});

async function call(method: string, path: string, as?: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (as) headers.authorization = `Bearer ${signAccessToken({ id: as, email: `${as}@example.test` })}`;
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return response.status;
}

const workerBody = (companyId?: string, extra: Record<string, unknown> = {}) => ({
  fullName: "Nguyen Van A",
  dateOfBirth: "1995-05-05",
  phone: "0900000001",
  gender: "male",
  ...(companyId ? { companyId } : {}),
  ...extra,
});

const adminEndpoints: [string, string, unknown?][] = [
  ["GET", "/api/admin/overview"],
  ["GET", "/api/admin/users"],
  ["PATCH", `/api/admin/users/${ids.sale}/status`, { status: "approved", role: "sale" }],
  ["PATCH", `/api/admin/users/${ids.sale}/role`, { role: "admin" }],
  ["DELETE", `/api/admin/users/${ids.sale}`],
  ["PUT", `/api/admin/users/${ids.nvvp}/worker-list-grant`],
  ["DELETE", `/api/admin/users/${ids.nvvp}/worker-list-grant`],
  ["GET", "/api/admin/audit-logs"],
];

test("every admin endpoint rejects non-admin roles and never reaches the service", async () => {
  for (const [method, path, body] of adminEndpoints) {
    for (const user of [ids.manager, ids.sale, ids.nvvp, ids.legacy]) {
      assert.equal(await call(method, path, user, body), 403, `${method} ${path}`);
    }
    assert.equal(await call(method, path, undefined, body), 401);
  }
  assert.deepEqual(adminCalls, []);
});

test("a pending admin with an old JWT cannot use admin endpoints", async () => {
  assert.equal(await call("GET", "/api/admin/users", ids.pending), 403);
  assert.deepEqual(adminCalls, []);
});

test("an active admin reaches every admin endpoint", async () => {
  for (const [method, path, body] of adminEndpoints) {
    assert.equal(await call(method, path, ids.admin, body), 200, `${method} ${path}`);
  }
  assert.equal(adminCalls.length, adminEndpoints.length);
});

test("a user cannot approve or promote themselves through the admin API", async () => {
  assert.equal(await call("PATCH", `/api/admin/users/${ids.pending}/status`, ids.pending, { status: "approved", role: "admin" }), 403);
  assert.equal(await call("PATCH", `/api/admin/users/${ids.sale}/role`, ids.sale, { role: "admin" }), 403);
  assert.deepEqual(adminCalls, []);
});

test("an admin demoted mid-session loses admin access on the next request", async () => {
  assert.equal(await call("GET", "/api/admin/users", ids.admin), 200);
  account(ids.admin, "sale");
  assert.equal(await call("GET", "/api/admin/users", ids.admin), 403);
});

test("admin input is validated before reaching the service", async () => {
  assert.equal(await call("PATCH", `/api/admin/users/${ids.sale}/role`, ids.admin, { role: "root" }), 400);
  assert.equal(await call("PATCH", `/api/admin/users/${ids.sale}/role`, ids.admin, { role: "user" }), 400);
  assert.equal(await call("PATCH", `/api/admin/users/${ids.sale}/status`, ids.admin, { status: "pending" }), 400);
  assert.equal(await call("DELETE", "/api/admin/users/not-a-uuid", ids.admin), 400);
  assert.deepEqual(adminCalls, []);
});

test("sale lists, views and edits only profiles assigned to that sale, and can never delete", async () => {
  assert.equal(await call("GET", "/api/workers", ids.sale), 200);
  assert.deepEqual(workerCalls.at(-1)?.args[0], { saleUserId: ids.sale });

  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_B}`, ids.sale), 403);

  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, ids.sale]);
  assert.equal(await call("PUT", `/api/workers/${WORKER_B}`, ids.sale, workerBody(COMPANY_B)), 403);

  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.sale), 403);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_B}`, ids.sale), 403);

  assert.equal(await call("POST", "/api/workers", ids.sale, workerBody()), 201);
  assert.deepEqual(workerCalls.map((entry) => entry.name), ["list", "getById", "update", "create"]);
});

test("when sale_user_id is reassigned from Sale A to Sale B, permissions transfer immediately", async () => {
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A)), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.saleB), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.saleB, workerBody(COMPANY_A)), 403);

  // Admin reassigns WORKER_A from Sale A to Sale B
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.admin, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 200);

  // Sale A immediately loses view and edit rights; Sale B immediately gains them
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A)), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.saleB), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.saleB, workerBody(COMPANY_A)), 200);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.saleB), 403);
});

test("PUT without saleUserId keeps the stored Sale; explicit values are validated", async () => {
  const missing = id(77);
  account(id(70), "sale");
  account(id(71), "sale", { status: "disabled" });
  account(id(72), "sale", { deletedAt: new Date() });
  account(id(73), "sale", { status: "pending" });
  const path = `/api/workers/${WORKER_A}`;

  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A)), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, undefined]);

  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: id(70) })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, id(70)]);

  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: null })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, null]);

  const before = workerCalls.length;
  for (const bad of [missing, ids.nvvp, ids.manager, ids.admin, id(71), id(72), id(73)]) {
    assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: bad })), 400);
    assert.equal(await call("POST", "/api/workers", ids.admin, workerBody(COMPANY_A, { saleUserId: bad })), 400);
  }
  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: "not-a-uuid" })), 400);
  assert.equal(workerCalls.length, before);
});

test("sale-created profiles are always owned by that sale, whatever the body says", async () => {
  await call("POST", "/api/workers", ids.sale, workerBody(COMPANY_B, { saleUserId: ids.admin }));
  assert.deepEqual(workerCalls[0].args, [ids.sale, COMPANY_B, ids.sale]);
});

test("nvvp without grant is refused on all worker endpoints; nvvp with grant manages all profiles across Sales", async () => {
  assert.equal(await call("GET", "/api/workers", ids.nvvp), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.nvvp), 403);
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A)), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.nvvp, workerBody(COMPANY_A)), 403);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.nvvp), 403);
  assert.equal(workerCalls.length, 0);

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", "/api/workers", ids.nvvp), 200);
  assert.equal(workerCalls.at(-1)?.args[0], null);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.nvvp), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_B}`, ids.nvvp), 200);
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A)), 201);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.nvvp, workerBody(COMPANY_A)), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_B}`, ids.nvvp, workerBody(COMPANY_B)), 200);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.nvvp), 200);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_B}`, ids.nvvp), 200);
  assert.deepEqual(workerCalls.map((entry) => entry.name), [
    "list",
    "getById",
    "getById",
    "create",
    "update",
    "update",
    "softDelete",
    "softDelete",
  ]);
});

test("revoking the nvvp grant takes effect on the next request and updates /api/auth/me", async () => {
  const fetchMe = async (userId: string) => {
    const token = signAccessToken({ id: userId, email: `${userId}@example.test` });
    const response = await fetch(`${baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: (await response.json()) as { user: { role: string; hasWorkerListGrant: boolean } } };
  };

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", "/api/workers", ids.nvvp), 200);
  assert.equal((await fetchMe(ids.nvvp)).body.user.hasWorkerListGrant, true);

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: false });
  assert.equal(await call("GET", "/api/workers", ids.nvvp), 403);
  assert.equal((await fetchMe(ids.nvvp)).body.user.hasWorkerListGrant, false);
});

test("the removed manager role is refused everywhere, including after a role change back", async () => {
  for (const [method, path, body] of [
    ["GET", "/api/workers"],
    ["POST", "/api/workers", workerBody(COMPANY_A)],
    ["GET", `/api/workers/${WORKER_A}`],
    ["PUT", `/api/workers/${WORKER_A}`, workerBody(COMPANY_A)],
    ["DELETE", `/api/workers/${WORKER_A}`],
  ] as [string, string, unknown?][]) {
    assert.equal(await call(method, path, ids.manager, body), 403, `${method} ${path}`);
  }
  assert.equal(workerCalls.length, 0);

  account(ids.manager, "sale");
  assert.equal(await call("GET", "/api/workers", ids.manager), 200);
  assert.equal(await call("POST", "/api/workers", ids.manager, workerBody()), 201);
});

test("manager cannot be assigned through the API: the company assignment routes no longer exist", async () => {
  assert.equal(await call("PUT", `/api/admin/users/${ids.sale}/companies/${COMPANY_A}`, ids.admin), 404);
  assert.equal(await call("DELETE", `/api/admin/users/${ids.sale}/companies/${COMPANY_A}`, ids.admin), 404);
  assert.equal(await call("PATCH", `/api/admin/users/${ids.sale}/role`, ids.admin, { role: "manager" }), 400);
  assert.equal(await call("PATCH", `/api/admin/users/${ids.sale}/status`, ids.admin, { status: "approved", role: "manager" }), 400);
  assert.deepEqual(adminCalls, []);
});

test("admin manages every profile", async () => {
  assert.equal(await call("GET", "/api/workers", ids.admin), 200);
  assert.equal(workerCalls[0].args[0], null);
  assert.equal(await call("GET", `/api/workers/${WORKER_B}`, ids.admin), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_B}`, ids.admin, workerBody(COMPANY_B)), 200);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_B}`, ids.admin), 200);
});

test("pending, legacy-user and unauthenticated callers get no worker access", async () => {
  for (const user of [ids.pending, ids.legacy]) {
    assert.equal(await call("GET", "/api/workers", user), 403);
    assert.equal(await call("POST", "/api/workers", user, workerBody()), 403);
  }
  assert.equal(await call("GET", "/api/workers"), 401);
  assert.equal(workerCalls.length, 0);
});

test("unknown profiles return 404 only to roles allowed to look", async () => {
  assert.equal(await call("GET", `/api/workers/${id(999)}`, ids.admin), 404);
  assert.equal(await call("GET", `/api/workers/${id(999)}`, ids.sale), 403);
});

test("invalid profile payloads are rejected before the service", async () => {
  assert.equal(await call("POST", "/api/workers", ids.sale, { fullName: "x" }), 400);
  assert.equal(await call("POST", "/api/workers", ids.sale, workerBody(undefined, { nationalId: "12ab" })), 400);
  assert.equal(workerCalls.length, 0);
});

test("GET /api/workers forwards filters and strips saleUserId when caller is a Sale", async () => {
  const qs = `page=2&pageSize=20&search=Nguyen&companyId=${COMPANY_A}&centerName=Bac%20Ninh&saleUserId=${ids.saleB}`;
  assert.equal(await call("GET", `/api/workers?${qs}`, ids.admin), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    null,
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", saleUserId: ids.saleB },
  ]);

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", `/api/workers?${qs}`, ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    null,
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", saleUserId: ids.saleB },
  ]);

  // Sale cannot override their own scope via saleUserId query parameter
  assert.equal(await call("GET", `/api/workers?${qs}`, ids.sale), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    { saleUserId: ids.sale },
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh" },
  ]);
});

test("GET /api/workers/sales is allowed only for Admin and granted NVVP, and refused for Sale or ungranted NVVP", async () => {
  assert.equal(await call("GET", "/api/workers/sales", ids.sale), 403);
  assert.equal(await call("GET", "/api/workers/sales", ids.nvvp), 403);
  assert.equal(await call("GET", "/api/workers/sales", ids.pending), 403);
  assert.equal(await call("GET", "/api/workers/sales"), 401);
  assert.equal(workerCalls.length, 0);

  assert.equal(await call("GET", "/api/workers/sales", ids.admin), 200);
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", "/api/workers/sales", ids.nvvp), 200);
  assert.deepEqual(workerCalls.map((entry) => entry.name), ["listSales", "listSales"]);
});

const validJpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

async function uploadMultipart(
  method: "PUT" | "POST",
  path: string,
  asUserId: string | undefined,
  fileBytes: Buffer,
  mimeType: string,
  filename = "cccd.jpg"
) {
  const boundary = "----WorkerIdCardTestBoundary987654";
  const header = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    "utf8"
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const body = Buffer.concat([header, fileBytes, footer]);
  const headers: Record<string, string> = {
    "content-type": `multipart/form-data; boundary=${boundary}`,
  };
  if (asUserId) {
    headers.authorization = `Bearer ${signAccessToken({ id: asUserId, email: `${asUserId}@example.test` })}`;
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  return response;
}

test("ID-card endpoints enforce role & scope permissions before reading or writing files", async () => {
  // Ungranted NVVP refused (403) on status, view, and upload
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-cards`, ids.nvvp), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-card/front`, ids.nvvp), 403);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.nvvp, validJpegBuffer, "image/jpeg")).status,
    403
  );
  assert.equal(workerCalls.length, 0);

  // Sale A can view & upload on WORKER_A (assigned to Sale A), but is refused (403) on WORKER_B (assigned to Sale B)
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-cards`, ids.sale), 200);
  const viewRes = await fetch(`${baseUrl}/api/workers/${WORKER_A}/id-card/front`, {
    headers: { authorization: `Bearer ${signAccessToken({ id: ids.sale, email: "sale@example.test" })}` },
  });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.headers.get("content-type"), "image/jpeg");
  assert.equal(viewRes.headers.get("cache-control"), "private, no-store");
  assert.equal(viewRes.headers.get("x-content-type-options"), "nosniff");

  const saleUploadOwn = await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.sale, validJpegBuffer, "image/jpeg");
  assert.equal(saleUploadOwn.status, 200);

  // Missing side returns 404 for authorized caller
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-card/back`, ids.sale), 404);

  // Sale A refused on WORKER_B
  assert.equal(await call("GET", `/api/workers/${WORKER_B}/id-cards`, ids.sale), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_B}/id-card/front`, ids.sale), 403);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_B}/id-card/front`, ids.sale, validJpegBuffer, "image/jpeg")).status,
    403
  );

  // Granted NVVP and Admin can view & upload/replace across all profiles
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", `/api/workers/${WORKER_B}/id-cards`, ids.nvvp), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_B}/id-card/front`, ids.nvvp), 200);
  assert.equal(
    (await uploadMultipart("POST", `/api/workers/${WORKER_B}/id-card/back`, ids.nvvp, validPngBuffer, "image/png", "back.png")).status,
    200
  );
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_B}/id-card/front`, ids.admin, validJpegBuffer, "image/jpeg")).status,
    200
  );
});

test("ID-card validation rejects invalid side, non-JPEG/PNG, spoofed MIME/magic bytes, empty files, and >5MB files", async () => {
  // Invalid side parameter
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-card/left`, ids.admin), 400);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/left`, ids.admin, validJpegBuffer, "image/jpeg")).status,
    400
  );

  // Non-JPEG/PNG MIME (e.g. PDF / SVG / GIF)
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.admin, Buffer.from("%PDF-1.7"), "application/pdf", "doc.pdf"))
      .status,
    400
  );

  // Spoofed MIME: declared image/jpeg but bytes are text/HTML or PNG
  assert.equal(
    (
      await uploadMultipart(
        "PUT",
        `/api/workers/${WORKER_A}/id-card/front`,
        ids.admin,
        Buffer.from("not-an-image-at-all"),
        "image/jpeg"
      )
    ).status,
    400
  );
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.admin, validPngBuffer, "image/jpeg")).status,
    400
  );

  // Empty file
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.admin, Buffer.alloc(0), "image/jpeg")).status,
    400
  );

  // > 5MB file rejected
  const overFiveMb = Buffer.alloc(5 * 1024 * 1024 + 10, 0xff);
  overFiveMb[0] = 0xff;
  overFiveMb[1] = 0xd8;
  overFiveMb[2] = 0xff;
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.admin, overFiveMb, "image/jpeg")).status,
    400
  );

  // Direct unit checks on utility functions
  assert.equal(detectImageMime(validJpegBuffer), "image/jpeg");
  assert.equal(detectImageMime(validPngBuffer), "image/png");
  assert.equal(detectImageMime(Buffer.from("GIF89a")), null);
  assert.throws(() => validateIdCardPayload(Buffer.alloc(0), "image/jpeg"));
  assert.throws(() => validateIdCardPayload(overFiveMb, "image/jpeg"));
  assert.throws(() => resolveSafeStoragePath("../secret.jpg"));
  assert.throws(() => resolveSafeStoragePath("nested/a0000000-0000-4000-8000-000000000001.jpg"));

  // No public static route exposes storage files
  const staticProbe = await fetch(`${baseUrl}/storage/worker-ids/a0000000-0000-4000-8000-000000000001.jpg`);
  assert.equal(staticProbe.status, 404);
});

test("persistent ID-card cleanup queue survives restarts, protects active keys, halts on DB errors, and handles concurrent updates safely", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "worker-idcard-cleanup-test-"));
  try {
    const keyOld1 = generateStorageKey("image/jpeg");
    const keyOld2 = generateStorageKey("image/png");
    const keyActive = generateStorageKey("image/jpeg");

    const pathOld1 = await writeIdCardFile(keyOld1, validJpegBuffer, tempRoot);
    const pathOld2 = await writeIdCardFile(keyOld2, validPngBuffer, tempRoot);
    const pathActive = await writeIdCardFile(keyActive, validJpegBuffer, tempRoot);

    // 1. Simulate post-DB-commit unlink failure (e.g. Windows EBUSY lock)
    const removed = await tryDeleteReplacedIdCardFile(keyOld1, {
      rootDir: tempRoot,
      unlinkFn: async () => {
        const err = new Error("Resource busy or locked") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      },
    });
    assert.equal(removed, false);

    // Old file still exists on disk and is recorded in the persistent manifest on disk
    await fs.access(pathOld1);
    const persistedRaw = JSON.parse(await fs.readFile(path.join(tempRoot, ".cleanup-queue.json"), "utf8")) as {
      keys: string[];
    };
    assert.deepEqual(persistedRaw.keys, [keyOld1]);

    // 2. Simulate restart recovery + concurrent enqueue of multiple keys (including keyActive to test active protection)
    await Promise.all([
      enqueueIdCardCleanup(keyOld2, tempRoot),
      enqueueIdCardCleanup(keyActive, tempRoot),
      enqueueIdCardCleanup(keyOld1, tempRoot), // duplicate must be deduplicated
    ]);
    const queueAfterRestartRead = await readCleanupQueue(tempRoot);
    assert.deepEqual(new Set(queueAfterRestartRead), new Set([keyOld1, keyOld2, keyActive]));

    // 3. When DB check fails/throws, NO file is deleted and all keys stay in the persistent queue
    const dbDownResult = await processIdCardCleanupQueue({
      rootDir: tempRoot,
      isKeyActiveInDb: async () => {
        throw new Error("Simulated SQL connection failure");
      },
    });
    assert.deepEqual(dbDownResult.deleted, []);
    assert.deepEqual(new Set(dbDownResult.remaining), new Set([keyOld1, keyOld2, keyActive]));
    await fs.access(pathOld1);
    await fs.access(pathOld2);
    await fs.access(pathActive);

    // 4. Two concurrent cleanup runs: active key is refused/protected AND kept in remaining queue; replaced keys are deleted once
    const [runA, runB] = await Promise.all([
      processIdCardCleanupQueue({
        rootDir: tempRoot,
        isKeyActiveInDb: async (key) => key === keyActive,
      }),
      processIdCardCleanupQueue({
        rootDir: tempRoot,
        isKeyActiveInDb: async (key) => key === keyActive,
      }),
    ]);

    const combinedDeleted = [...runA.deleted, ...runB.deleted];
    assert.deepEqual(new Set(combinedDeleted), new Set([keyOld1, keyOld2]));
    assert.ok(runA.skippedActive.includes(keyActive) || runB.skippedActive.includes(keyActive));

    // Active key MUST remain in the queue for future retry when it transitions to inactive
    assert.deepEqual(await readCleanupQueue(tempRoot), [keyActive]);

    // Replaced files were removed; active file is completely untouched!
    await assert.rejects(fs.access(pathOld1));
    await assert.rejects(fs.access(pathOld2));
    assert.deepEqual(await fs.readFile(pathActive), validJpegBuffer);

    // 5. Once keyActive transitions to inactive (isKeyActiveInDb -> false), the next cleanup pass deletes it and empties the queue
    const afterInactiveRun = await processIdCardCleanupQueue({
      rootDir: tempRoot,
      isKeyActiveInDb: async () => false,
    });
    assert.deepEqual(afterInactiveRun.deleted, [keyActive]);
    assert.deepEqual(afterInactiveRun.remaining, []);
    assert.deepEqual(await readCleanupQueue(tempRoot), []);
    await assert.rejects(fs.access(pathActive));
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("Windows atomic rename retries transient EPERM/EACCES, preserves old manifest & new keys via fallback on total failure, and scheduler runs without overlap", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "worker-idcard-win-rename-test-"));
  try {
    const key1 = generateStorageKey("image/jpeg");
    const key2 = generateStorageKey("image/png");
    const key3 = generateStorageKey("image/jpeg");
    const path1 = await writeIdCardFile(key1, validJpegBuffer, tempRoot);
    const path2 = await writeIdCardFile(key2, validPngBuffer, tempRoot);
    const path3 = await writeIdCardFile(key3, validJpegBuffer, tempRoot);

    // 1. Rename succeeds on retry after 2 transient EPERM/EACCES errors
    let renameAttempts = 0;
    await enqueueIdCardCleanup(key1, tempRoot, {
      retryDelayMs: 2,
      renameFn: async (oldPath, newPath) => {
        renameAttempts += 1;
        if (renameAttempts <= 2) {
          const err = new Error("Transient Windows lock") as NodeJS.ErrnoException;
          err.code = renameAttempts === 1 ? "EPERM" : "EACCES";
          throw err;
        }
        await fs.rename(oldPath, newPath);
      },
    });
    assert.equal(renameAttempts, 3, "must succeed on 3rd attempt after 2 transient errors");
    const manifestPath = path.join(tempRoot, ".cleanup-queue.json");
    const manifestAfterKey1 = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { keys: string[] };
    assert.deepEqual(manifestAfterKey1.keys, [key1]);

    // 2. Rename fails all attempts (initial + 3 retries = 4 attempts):
    //    Old manifest (.cleanup-queue.json) must remain intact ([key1]), .tmp file must be cleaned up,
    //    and key2 must still be preserved via fallback (both disk fallback journal and memory)!
    let failedAttempts = 0;
    await tryDeleteReplacedIdCardFile(key2, {
      rootDir: tempRoot,
      retryDelayMs: 2,
      unlinkFn: async () => {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      },
      renameFn: async () => {
        failedAttempts += 1;
        const err = new Error("Persistent EPERM on manifest") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });
    assert.equal(failedAttempts, 4, "1 initial + 3 retries = 4 total attempts");

    // Old manifest file on disk is still intact and valid JSON containing [key1]
    const oldManifestStillIntact = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { keys: string[] };
    assert.deepEqual(oldManifestStillIntact.keys, [key1]);

    // No orphan .tmp files left behind, and fallback journal file exists
    const dirEntries = await fs.readdir(tempRoot);
    assert.equal(dirEntries.some((e) => e.endsWith(".tmp")), false, "no .tmp file left behind");
    assert.equal(dirEntries.some((e) => e.startsWith(".cleanup-queue.fallback.")), true, "fallback journal saved on disk");

    // Reading the queue merges the main manifest + fallback so key2 is NOT lost!
    const mergedQueue = await readCleanupQueue(tempRoot);
    assert.deepEqual(new Set(mergedQueue), new Set([key1, key2]));

    // 3. Scheduler test: runs startup cleanup, does not overlap slow ticks, survives cleanup errors, and cleans up queued files
    await enqueueIdCardCleanup(key3, tempRoot);
    let activeCalls = 0;
    let maxConcurrentCalls = 0;
    let totalTicks = 0;

    const scheduler = startIdCardCleanupScheduler({
      intervalMs: 15,
      runCleanupFn: async () => {
        activeCalls += 1;
        if (activeCalls > maxConcurrentCalls) maxConcurrentCalls = activeCalls;
        totalTicks += 1;
        try {
          if (totalTicks === 1) {
            // Simulate a slow startup tick that fails with an error (must not overlap with interval ticks or crash)
            await new Promise((r) => setTimeout(r, 45));
            throw new Error("Simulated transient cleanup error on startup");
          }
          await processIdCardCleanupQueue({
            rootDir: tempRoot,
            isKeyActiveInDb: async () => false,
          });
        } finally {
          activeCalls -= 1;
        }
      },
    });

    await scheduler.initialRun;
    await new Promise((r) => setTimeout(r, 50));
    scheduler.stop();

    assert.equal(maxConcurrentCalls, 1, "periodic cleanup ticks must never overlap");
    assert.ok(totalTicks >= 2, "startup tick and subsequent periodic tick both executed");
    assert.deepEqual(await readCleanupQueue(tempRoot), []);
    await assert.rejects(fs.access(path1));
    await assert.rejects(fs.access(path2));
    await assert.rejects(fs.access(path3));
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("writeFile(tmpPath) ENOSPC failure preserves keys in fallbackKeysByRoot and attempts fallback journal without altering old manifest or deleting files", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "worker-idcard-enospc-test-"));
  try {
    const keyInitial = generateStorageKey("image/jpeg");
    const keyEnospc1 = generateStorageKey("image/png");
    const keyEnospc2 = generateStorageKey("image/jpeg");

    const pathInitial = await writeIdCardFile(keyInitial, validJpegBuffer, tempRoot);
    const pathEnospc1 = await writeIdCardFile(keyEnospc1, validPngBuffer, tempRoot);
    const pathEnospc2 = await writeIdCardFile(keyEnospc2, validJpegBuffer, tempRoot);

    // Seed an existing valid manifest with [keyInitial]
    await enqueueIdCardCleanup(keyInitial, tempRoot);
    const manifestPath = path.join(tempRoot, ".cleanup-queue.json");
    const initialManifestText = await fs.readFile(manifestPath, "utf8");

    // Case A: writeFile(tmpPath) fails with ENOSPC, fallback journal write succeeds
    const writeTargetsA: string[] = [];
    await tryDeleteReplacedIdCardFile(keyEnospc1, {
      rootDir: tempRoot,
      unlinkFn: async () => {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      },
      writeFileFn: async (targetPath, content, encoding) => {
        writeTargetsA.push(path.basename(targetPath));
        if (targetPath.endsWith(".tmp")) {
          const err = new Error("No space left on device") as NodeJS.ErrnoException;
          err.code = "ENOSPC";
          throw err;
        }
        await fs.writeFile(targetPath, content, encoding);
      },
    });

    assert.equal(writeTargetsA.length, 2, "must attempt .tmp write first and then fallback journal write");
    assert.ok(writeTargetsA[0].endsWith(".tmp"));
    assert.ok(writeTargetsA[1].startsWith(".cleanup-queue.fallback."));
    assert.ok(getInMemoryFallbackKeys(tempRoot).includes(keyEnospc1), "key must be in fallbackKeysByRoot");
    assert.equal(await fs.readFile(manifestPath, "utf8"), initialManifestText, "old manifest must remain untouched");

    // Case B: BOTH writeFile(tmpPath) AND writeFile(fallbackPath) fail with ENOSPC
    const writeTargetsB: string[] = [];
    await tryDeleteReplacedIdCardFile(keyEnospc2, {
      rootDir: tempRoot,
      unlinkFn: async () => {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      },
      writeFileFn: async (targetPath) => {
        writeTargetsB.push(path.basename(targetPath));
        const err = new Error("No space left on device") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      },
    });

    assert.equal(writeTargetsB.length, 2, "must attempt both .tmp write and fallback journal write");
    assert.ok(writeTargetsB[0].endsWith(".tmp"));
    assert.ok(writeTargetsB[1].startsWith(".cleanup-queue.fallback."));

    // Even when both disk writes fail with ENOSPC, keyEnospc2 is preserved in RAM (fallbackKeysByRoot)
    const inRamKeys = getInMemoryFallbackKeys(tempRoot);
    assert.ok(inRamKeys.includes(keyEnospc1));
    assert.ok(inRamKeys.includes(keyEnospc2));
    assert.deepEqual(new Set(await readCleanupQueue(tempRoot)), new Set([keyInitial, keyEnospc1, keyEnospc2]));

    // Old manifest is still completely unchanged, and none of the image files were mistakenly deleted
    assert.equal(await fs.readFile(manifestPath, "utf8"), initialManifestText);
    await fs.access(pathInitial);
    await fs.access(pathEnospc1);
    await fs.access(pathEnospc2);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});


