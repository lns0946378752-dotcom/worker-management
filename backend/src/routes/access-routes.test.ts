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
import {
  COMPANY_NOT_FOUND_MESSAGE,
  DUPLICATE_NATIONAL_ID_MESSAGE,
  isSqlCompanyForeignKeyError,
  isSqlDuplicateNationalIdError,
  rethrowWorkerWriteError,
  startIdCardCleanupScheduler,
} from "../services/worker-service.js";
import { HttpError } from "../utils/http-error.js";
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
const WORKER_NVVP_A = id(803);
const WORKER_NVVP_B = id(804);
const ids = {
  admin: id(1),
  manager: id(2) /* leftover row with the removed role */,
  sale: id(3),
  saleB: id(7),
  nvvp: id(4),
  nvvpB: id(8),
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
  overview: async () => (adminCalls.push("overview"), { workers: { total: 0, newToday: 0, todayDate: "2026-11-30" }, accounts: { pending: 0, active: 0 }, companies: 0 }),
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
const workerNvvp = new Map<string, string | null>();
const workerService: WorkerService = {
  async list(scope, page, pageSize, filters) {
    workerCalls.push({ name: "list", args: [scope, page, pageSize, filters ?? {}] });
    return { items: [], total: 0 };
  },
  async listSales() {
    workerCalls.push({ name: "listSales", args: [] });
    return [{ id: ids.sale, fullName: "sale", email: "sale@example.test" }];
  },
  async listNvvps() {
    workerCalls.push({ name: "listNvvps", args: [] });
    return [
      { id: ids.nvvp, fullName: "nvvp", email: "nvvp@example.test" },
      { id: ids.nvvpB, fullName: "nvvpB", email: "nvvpb@example.test" },
    ];
  },
  async listAssignees() {
    workerCalls.push({ name: "listAssignees", args: [] });
    return [
      { id: ids.sale, fullName: "sale", email: "sale@example.test", role: "sale" as const },
      { id: ids.nvvp, fullName: "nvvp", email: "nvvp@example.test", role: "nvvp" as const },
      { id: ids.nvvpB, fullName: "nvvpB", email: "nvvpb@example.test", role: "nvvp" as const },
    ];
  },
  async getScope(workerId) {
    return workerCompany.has(workerId)
      ? {
          companyId: workerCompany.get(workerId)!,
          saleUserId: workerSale.get(workerId) ?? null,
          nvvpUserId: workerNvvp.get(workerId) ?? null,
        }
      : null;
  },
  async getById(workerId) {
    workerCalls.push({ name: "getById", args: [workerId] });
    return { id: workerId };
  },
  async create(createdBy, input, saleUserId, nvvpUserId = null) {
    workerCalls.push({ name: "create", args: [createdBy, input.companyId, saleUserId, nvvpUserId] });
    const createdId = id(850 + workerCalls.length);
    workerCompany.set(createdId, input.companyId ?? null);
    workerSale.set(createdId, saleUserId);
    workerNvvp.set(createdId, nvvpUserId ?? null);
    return { id: createdId };
  },
  async update(workerId, _input, saleUserId, nvvpUserId = undefined) {
    if (saleUserId !== undefined) workerSale.set(workerId, saleUserId);
    if (nvvpUserId !== undefined) workerNvvp.set(workerId, nvvpUserId);
    workerCalls.push({ name: "update", args: [workerId, saleUserId, nvvpUserId] });
  },
  async isAssignableSale(userId) {
    const target = accounts.get(userId);
    return !!target && target.role === "sale" && target.status === "approved" && !target.deletedAt;
  },
  async isAssignableNvvp(userId) {
    const target = accounts.get(userId);
    return !!target && target.role === "nvvp" && target.status === "approved" && !target.deletedAt;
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
  workerNvvp.clear();
  workerCompany.set(WORKER_A, COMPANY_A);
  workerCompany.set(WORKER_B, COMPANY_B);
  workerCompany.set(WORKER_NVVP_A, COMPANY_A);
  workerCompany.set(WORKER_NVVP_B, COMPANY_B);
  workerSale.set(WORKER_A, ids.sale);
  workerSale.set(WORKER_B, ids.saleB);
  workerNvvp.set(WORKER_NVVP_A, ids.nvvp);
  workerNvvp.set(WORKER_NVVP_B, ids.nvvpB);
  account(ids.admin, "admin");
  account(ids.manager, "manager");
  account(ids.sale, "sale");
  account(ids.saleB, "sale");
  account(ids.nvvp, "nvvp");
  account(ids.nvvpB, "nvvp");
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

  // GET /api/admin/overview and GET /api/admin/users must include Cache-Control: private, no-store
  const overviewRes = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${signAccessToken({ id: ids.admin, email: "admin@example.test" })}` },
  });
  assert.equal(overviewRes.status, 200);
  assert.equal(overviewRes.headers.get("cache-control"), "private, no-store");

  const usersRes = await fetch(`${baseUrl}/api/admin/users?status=deleted`, {
    headers: { authorization: `Bearer ${signAccessToken({ id: ids.admin, email: "admin@example.test" })}` },
  });
  assert.equal(usersRes.status, 200);
  assert.equal(usersRes.headers.get("cache-control"), "private, no-store");
  assert.equal(await call("GET", "/api/admin/users?status=disabled", ids.admin), 200);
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
  assert.equal(await call("GET", "/api/admin/users?status=unknown", ids.admin), 400);
  assert.deepEqual(adminCalls, []);
});

test("sale lists, views and edits only profiles assigned to that sale, and can never delete", async () => {
  assert.equal(await call("GET", "/api/workers", ids.sale), 200);
  assert.deepEqual(workerCalls.at(-1)?.args[0], { saleUserId: ids.sale });

  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_B}`, ids.sale), 403);

  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, undefined, undefined]);
  assert.equal(await call("PUT", `/api/workers/${WORKER_B}`, ids.sale, workerBody(COMPANY_B)), 403);

  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.sale), 403);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_B}`, ids.sale), 403);

  assert.equal(await call("POST", "/api/workers", ids.sale, workerBody()), 201);
  assert.deepEqual(workerCalls.map((entry) => entry.name), ["list", "getById", "update", "create"]);
});

test("when sale_user_id is reassigned from Sale A to Sale B by Admin or granted NVVP, permissions transfer immediately", async () => {
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A)), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.saleB), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.saleB, workerBody(COMPANY_A)), 403);

  // Sale A cannot reassign their own WORKER_A to Sale B via PUT (saleUserId is ignored -> undefined)
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, undefined, undefined]);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 200);

  // Admin reassigns WORKER_A from Sale A to Sale B
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.admin, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, ids.saleB, null]);

  // Sale A immediately loses view, edit, and ID-card rights; Sale B immediately gains them
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.sale, workerBody(COMPANY_A)), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-cards`, ids.sale), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.saleB), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.saleB, workerBody(COMPANY_A)), 200);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.saleB), 403);

  // Granted NVVP reassigns WORKER_A back to Sale A
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.nvvp, workerBody(COMPANY_A, { saleUserId: ids.sale })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, ids.sale, null]);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.sale), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.saleB), 403);
});

test("PUT without saleUserId keeps the stored Sale; explicit values are validated for Admin and granted NVVP, and ignored for Sale", async () => {
  const missing = id(77);
  account(id(70), "sale");
  account(id(71), "sale", { status: "disabled" });
  account(id(72), "sale", { deletedAt: new Date() });
  account(id(73), "sale", { status: "pending" });
  const path = `/api/workers/${WORKER_A}`;

  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A)), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, undefined, undefined]);

  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: id(70) })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, id(70), null]);

  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: null })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, null, undefined]);

  const before = workerCalls.length;
  for (const bad of [missing, ids.nvvp, ids.manager, ids.admin, id(71), id(72), id(73)]) {
    assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: bad })), 400);
    assert.equal(await call("POST", "/api/workers", ids.admin, workerBody(COMPANY_A, { saleUserId: bad })), 400);
  }
  assert.equal(await call("PUT", path, ids.admin, workerBody(COMPANY_A, { saleUserId: "not-a-uuid" })), 400);
  assert.equal(workerCalls.length, before);
});

test("Admin and granted NVVP can assign Sale on POST/PUT; Sale always gets sale_user_id = auth.id on POST and cannot spoof saleUserId or created_by", async () => {
  // 1. Admin creates profile and selects Sale B
  assert.equal(await call("POST", "/api/workers", ids.admin, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 201);
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.admin, COMPANY_A, ids.saleB, null]);

  // 2. Granted NVVP creates profile and selects Sale B
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 201);
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.nvvp, COMPANY_A, ids.saleB, null]);

  // 3 & 4. Sale A creates profile while attempting to spoof saleUserId = Sale B and created_by = Admin
  const createRes = await fetch(`${baseUrl}/api/workers`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${signAccessToken({ id: ids.sale, email: "sale@example.test" })}`,
    },
    body: JSON.stringify(
      workerBody(COMPANY_B, {
        saleUserId: ids.saleB,
        createdBy: ids.admin,
        created_by: ids.admin,
      })
    ),
  });
  assert.equal(createRes.status, 201);
  const createdBySaleA = ((await createRes.json()) as { id: string }).id;

  // Both created_by and sale_user_id are forced to auth.id (ids.sale); spoofed saleUserId = Sale B is ignored
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.sale, COMPANY_B, ids.sale, null]);

  // 5 & 6. Sale A can view & edit their own profile, and any attempt to change saleUserId on PUT is ignored (undefined)
  assert.equal(await call("GET", `/api/workers/${createdBySaleA}`, ids.sale), 200);
  assert.equal(await call("PUT", `/api/workers/${createdBySaleA}`, ids.sale, workerBody(COMPANY_B, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [createdBySaleA, undefined, undefined]);
  assert.equal(await call("PUT", `/api/workers/${createdBySaleA}`, ids.sale, workerBody(COMPANY_B, { saleUserId: null })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [createdBySaleA, undefined, undefined]);
});

test("nvvp without grant has personal scope (nvvp_user_id); granted nvvp manages global list, transfers Sale, and still cannot delete or assign NVVP", async () => {
  // Ungranted NVVP A: personal list allowed, global list 403
  assert.equal(await call("GET", "/api/workers", ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args[0], { nvvpUserId: ids.nvvp });
  assert.equal(await call("GET", "/api/workers?scope=mine", ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args[0], { nvvpUserId: ids.nvvp });
  assert.equal(await call("GET", "/api/workers?scope=all", ids.nvvp), 403);

  // Ungranted NVVP A accesses own WORKER_NVVP_A, refused on Sale's WORKER_A & NVVP B's WORKER_NVVP_B
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_A}`, ids.nvvp), 200);
  assert.equal(await call("PUT", `/api/workers/${WORKER_NVVP_A}`, ids.nvvp, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_NVVP_A, undefined, undefined]);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.nvvp), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_B}`, ids.nvvp), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_NVVP_B}`, ids.nvvp, workerBody(COMPANY_B)), 403);
  assert.equal(await call("DELETE", `/api/workers/${WORKER_NVVP_A}`, ids.nvvp), 403);

  // Ungranted NVVP A creates profile -> nvvp_user_id = ids.nvvp, sale_user_id = null (ignores spoofed saleUserId)
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A, { saleUserId: ids.saleB })), 201);
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.nvvp, COMPANY_A, null, ids.nvvp]);
  // Can explicitly pass own nvvpUserId on POST, but cannot pass another NVVP's id
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A, { nvvpUserId: ids.nvvp })), 201);
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.nvvp, COMPANY_A, null, ids.nvvp]);
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A, { nvvpUserId: ids.nvvpB })), 403);

  // Granted NVVP A: accesses both mine and all, edits across system, transfers NVVP B's worker to Sale B (clears nvvp_user_id), cannot DELETE or set another nvvpUserId
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A, { saleUserId: ids.sale, nvvpUserId: ids.nvvp })), 400);
  assert.equal(await call("GET", "/api/workers?scope=mine", ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args[0], { nvvpUserId: ids.nvvp });
  assert.equal(await call("GET", "/api/workers?scope=all", ids.nvvp), 200);
  assert.equal(workerCalls.at(-1)?.args[0], null);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}`, ids.nvvp), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_B}`, ids.nvvp), 200);

  // Creating without Sale assigns nvvp_user_id = ids.nvvp; creating with Sale assigns sale_user_id = Sale B, nvvp_user_id = null
  assert.equal(await call("POST", "/api/workers", ids.nvvp, workerBody(COMPANY_A)), 201);
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.nvvp, COMPANY_A, null, ids.nvvp]);

  // Editing WORKER_NVVP_B with saleUserId=null keeps WORKER_NVVP_B's nvvp_user_id intact (undefined)
  assert.equal(await call("PUT", `/api/workers/${WORKER_NVVP_B}`, ids.nvvp, workerBody(COMPANY_B, { saleUserId: null })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_NVVP_B, null, undefined]);
  assert.equal(workerNvvp.get(WORKER_NVVP_B), ids.nvvpB);

  // Transferring WORKER_NVVP_B to Sale B sets sale_user_id = Sale B and clears nvvp_user_id = null -> NVVP B loses personal access immediately
  assert.equal(await call("PUT", `/api/workers/${WORKER_NVVP_B}`, ids.nvvp, workerBody(COMPANY_B, { saleUserId: ids.saleB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_NVVP_B, ids.saleB, null]);
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_B}`, ids.nvvpB), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_B}`, ids.saleB), 200);

  // Granted NVVP still cannot DELETE or assign/change nvvpUserId
  assert.equal(await call("DELETE", `/api/workers/${WORKER_A}`, ids.nvvp), 403);
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.nvvp, workerBody(COMPANY_A, { nvvpUserId: ids.nvvpB })), 403);
});

test("revoking the nvvp grant immediately blocks scope=all while keeping scope=mine active and updates /api/auth/me", async () => {
  const fetchMe = async (userId: string) => {
    const token = signAccessToken({ id: userId, email: `${userId}@example.test` });
    const response = await fetch(`${baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: (await response.json()) as { user: { role: string; hasWorkerListGrant: boolean } } };
  };

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", "/api/workers?scope=all", ids.nvvp), 200);
  assert.equal((await fetchMe(ids.nvvp)).body.user.hasWorkerListGrant, true);

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: false });
  assert.equal(await call("GET", "/api/workers?scope=all", ids.nvvp), 403);
  assert.equal(await call("GET", "/api/workers?scope=mine", ids.nvvp), 200);
  assert.equal((await fetchMe(ids.nvvp)).body.user.hasWorkerListGrant, false);
});

test("Admin manages NVVP assignment via /api/workers/nvvps and POST/PUT with single-owner conflict protection", async () => {
  const nvvpsRes = await fetch(`${baseUrl}/api/workers/nvvps`, {
    headers: { authorization: `Bearer ${signAccessToken({ id: ids.admin, email: "admin@example.test" })}` },
  });
  assert.equal(nvvpsRes.status, 200);
  assert.equal(nvvpsRes.headers.get("cache-control"), "private, no-store");
  const nvvpsBody = (await nvvpsRes.json()) as { items: { id: string; fullName: string; email: string }[] };
  assert.equal(nvvpsBody.items.length, 2);
  assert.deepEqual(nvvpsBody.items.map((item) => item.id), [ids.nvvp, ids.nvvpB]);
  assert.equal(await call("GET", "/api/workers/nvvps", ids.sale), 403);
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", "/api/workers/nvvps", ids.nvvp), 403);

  // Simultaneous saleUserId and nvvpUserId -> 400
  assert.equal(
    await call("POST", "/api/workers", ids.admin, workerBody(COMPANY_A, { saleUserId: ids.sale, nvvpUserId: ids.nvvp })),
    400
  );
  assert.equal(
    await call("PUT", `/api/workers/${WORKER_A}`, ids.admin, workerBody(COMPANY_A, { saleUserId: ids.sale, nvvpUserId: ids.nvvp })),
    400
  );

  // Admin transfers Sale worker WORKER_A -> NVVP A (clears sale_user_id)
  assert.equal(await call("PUT", `/api/workers/${WORKER_A}`, ids.admin, workerBody(COMPANY_A, { nvvpUserId: ids.nvvp })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_A, null, ids.nvvp]);

  // Admin transfers NVVP A -> NVVP B
  assert.equal(await call("PUT", `/api/workers/${WORKER_NVVP_A}`, ids.admin, workerBody(COMPANY_A, { nvvpUserId: ids.nvvpB })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_NVVP_A, null, ids.nvvpB]);

  // Admin clears both owners
  assert.equal(await call("PUT", `/api/workers/${WORKER_NVVP_A}`, ids.admin, workerBody(COMPANY_A, { saleUserId: null, nvvpUserId: null })), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [WORKER_NVVP_A, null, null]);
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

test("GET /api/workers forwards saleUserId and nvvpUserId filters for global scope and strips them for personal scopes", async () => {
  const qsSale = `page=2&pageSize=20&search=Nguyen&companyId=${COMPANY_A}&centerName=Bac%20Ninh&saleUserId=${ids.saleB}`;
  const qsNvvp = `page=1&pageSize=10&nvvpUserId=${ids.nvvpB}`;

  assert.equal(await call("GET", `/api/workers?${qsSale}`, ids.admin), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    null,
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", saleUserId: ids.saleB },
  ]);
  assert.equal(await call("GET", `/api/workers?${qsNvvp}`, ids.admin), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [null, 1, 10, { nvvpUserId: ids.nvvpB }]);
  assert.equal(await call("GET", "/api/workers?page=1&pageSize=10&unassigned=true", ids.admin), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [null, 1, 10, { unassigned: true }]);

  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", `/api/workers?${qsSale}`, ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    null,
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", saleUserId: ids.saleB },
  ]);
  assert.equal(await call("GET", `/api/workers?scope=all&${qsNvvp}`, ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [null, 1, 10, { nvvpUserId: ids.nvvpB }]);
  assert.equal(await call("GET", "/api/workers?scope=all&unassigned=true", ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [null, 1, 10, { unassigned: true }]);

  // Personal scope=mine for granted NVVP strips saleUserId, nvvpUserId, and unassigned filters
  assert.equal(await call("GET", `/api/workers?scope=mine&${qsSale}&nvvpUserId=${ids.nvvpB}&unassigned=true`, ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    { nvvpUserId: ids.nvvp },
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh" },
  ]);

  // Sale cannot override their own scope via saleUserId, nvvpUserId, or unassigned query parameters
  assert.equal(await call("GET", `/api/workers?${qsSale}&nvvpUserId=${ids.nvvpB}&unassigned=true`, ids.sale), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    { saleUserId: ids.sale },
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh" },
  ]);
  assert.equal(await call("GET", "/api/workers?scope=all&unassigned=true", ids.sale), 403);
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: false });
  assert.equal(await call("GET", "/api/workers?scope=all&unassigned=true", ids.nvvp), 403);

  // createdDate filter forwards cleanly for global & personal scopes and rejects invalid dates with 400
  assert.equal(await call("GET", `/api/workers?createdDate=2026-11-30&${qsSale}`, ids.admin), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    null,
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", saleUserId: ids.saleB, createdDate: "2026-11-30" },
  ]);
  assert.equal(await call("GET", `/api/workers?createdDate=2026-11-15&${qsSale}`, ids.sale), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    { saleUserId: ids.sale },
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", createdDate: "2026-11-15" },
  ]);
  assert.equal(await call("GET", `/api/workers?scope=mine&createdDate=2026-11-15&${qsSale}`, ids.nvvp), 200);
  assert.deepEqual(workerCalls.at(-1)?.args, [
    { nvvpUserId: ids.nvvp },
    2,
    20,
    { search: "Nguyen", companyId: COMPANY_A, centerName: "Bac Ninh", createdDate: "2026-11-15" },
  ]);
  assert.equal(await call("GET", "/api/workers?createdDate=2026-02-30", ids.admin), 400);
  assert.equal(await call("GET", "/api/workers?createdDate=invalid", ids.admin), 400);
});

test("GET /api/workers/sales and /api/workers/assignees are allowed only for Admin and granted NVVP, and refused for Sale, ungranted NVVP, or inactive accounts", async () => {
  for (const endpoint of ["/api/workers/sales", "/api/workers/assignees"]) {
    assert.equal(await call("GET", endpoint, ids.sale), 403, endpoint);
    assert.equal(await call("GET", endpoint, ids.nvvp), 403, endpoint);
    assert.equal(await call("GET", endpoint, ids.pending), 403, endpoint);
    assert.equal(await call("GET", endpoint), 401, endpoint);
  }
  assert.equal(workerCalls.length, 0);

  assert.equal(await call("GET", "/api/workers/sales", ids.admin), 200);
  assert.equal(await call("GET", "/api/workers/assignees", ids.admin), 200);
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });
  assert.equal(await call("GET", "/api/workers/sales", ids.nvvp), 200);
  assert.equal(await call("GET", "/api/workers/assignees", ids.nvvp), 200);
  assert.deepEqual(
    workerCalls.map((entry) => entry.name),
    ["listSales", "listAssignees", "listSales", "listAssignees"]
  );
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
  // Ungranted NVVP A can view & upload on own WORKER_NVVP_A, but is refused (403) on Sale's WORKER_A & NVVP B's WORKER_NVVP_B
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-cards`, ids.nvvp), 403);
  assert.equal(await call("GET", `/api/workers/${WORKER_A}/id-card/front`, ids.nvvp), 403);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_A}/id-card/front`, ids.nvvp, validJpegBuffer, "image/jpeg")).status,
    403
  );
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_B}/id-cards`, ids.nvvp), 403);
  assert.equal(workerCalls.length, 0);
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_A}/id-cards`, ids.nvvp), 200);
  assert.equal(await call("GET", `/api/workers/${WORKER_NVVP_A}/id-card/front`, ids.nvvp), 200);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${WORKER_NVVP_A}/id-card/front`, ids.nvvp, validJpegBuffer, "image/jpeg")).status,
    200
  );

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

test("SQL Server error codes 2601, 2627, and 547 are mapped to 409 Conflict and 400 Bad Request without leaking 500", () => {
  for (const sqlNum of [2601, 2627]) {
    const sqlErr = {
      name: "SequelizeDatabaseError",
      message: "Cannot insert duplicate key row in object 'dbo.worker_profiles' with unique index 'UX_worker_profiles_national_id'.",
      parent: { number: sqlNum, message: "Duplicate key" },
    };
    assert.equal(isSqlDuplicateNationalIdError(sqlErr), true);
    assert.throws(
      () => rethrowWorkerWriteError(sqlErr),
      (err: unknown) => err instanceof HttpError && err.statusCode === 409 && err.message === DUPLICATE_NATIONAL_ID_MESSAGE
    );
  }

  const fkErr = {
    name: "SequelizeForeignKeyConstraintError",
    message: "The INSERT statement conflicted with the FOREIGN KEY constraint 'FK_worker_profiles_company'.",
    original: { number: 547 },
  };
  assert.equal(isSqlCompanyForeignKeyError(fkErr), true);
  assert.throws(
    () => rethrowWorkerWriteError(fkErr),
    (err: unknown) => err instanceof HttpError && err.statusCode === 400 && err.message === COMPANY_NOT_FOUND_MESSAGE
  );
});

test("Sale A creates profile (auto-assigned to Sale A), uploads ID cards; Admin/NVVP transfers to Sale B -> Sale A blocked (403) even as creator, Sale B has access", async () => {
  account(ids.nvvp, "nvvp", { hasWorkerListGrant: true });

  // Step 1: Sale A creates profile -> automatically assigned to Sale A even if saleUserId = Sale B is spoofed
  const createRes = await fetch(`${baseUrl}/api/workers`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${signAccessToken({ id: ids.sale, email: "sale@example.test" })}`,
    },
    body: JSON.stringify(workerBody(COMPANY_A, { saleUserId: ids.saleB })),
  });
  assert.equal(createRes.status, 201);
  const createdWorkerId = ((await createRes.json()) as { id: string }).id;
  assert.deepEqual(workerCalls.at(-1)?.args, [ids.sale, COMPANY_A, ids.sale, null]);

  // Step 2: While owned by Sale A, Sale A uploads front and back ID cards (200), whereas Sale B is blocked (403)
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${createdWorkerId}/id-card/front`, ids.saleB, validJpegBuffer, "image/jpeg", "f.jpg")).status,
    403
  );
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${createdWorkerId}/id-card/front`, ids.sale, validJpegBuffer, "image/jpeg", "front.jpg")).status,
    200
  );
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${createdWorkerId}/id-card/back`, ids.sale, validPngBuffer, "image/png", "back.png")).status,
    200
  );

  // Step 3: Sale A tries to transfer saleUserId to Sale B via PUT -> ignored, stays with Sale A
  assert.equal(
    await call("PUT", `/api/workers/${createdWorkerId}`, ids.sale, workerBody(COMPANY_A, { saleUserId: ids.saleB })),
    200
  );
  assert.deepEqual(workerCalls.at(-1)?.args, [createdWorkerId, undefined, undefined]);
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}`, ids.sale), 200);

  // Step 4: Admin (or granted NVVP) transfers saleUserId from Sale A to Sale B
  assert.equal(
    await call("PUT", `/api/workers/${createdWorkerId}`, ids.admin, workerBody(COMPANY_A, { saleUserId: ids.saleB })),
    200
  );
  assert.deepEqual(workerCalls.at(-1)?.args, [createdWorkerId, ids.saleB, null]);

  // Step 5: After transfer, Sale A is blocked (403) on GET, PUT, and all ID-card endpoints despite created_by = Sale A
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}`, ids.sale), 403);
  assert.equal(await call("PUT", `/api/workers/${createdWorkerId}`, ids.sale, workerBody(COMPANY_A)), 403);
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}/id-cards`, ids.sale), 403);
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}/id-card/front`, ids.sale), 403);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${createdWorkerId}/id-card/front`, ids.sale, validJpegBuffer, "image/jpeg", "f2.jpg")).status,
    403
  );

  // Step 6: Sale B can now GET, PUT, and manage ID cards on the transferred profile
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}`, ids.saleB), 200);
  assert.equal(await call("PUT", `/api/workers/${createdWorkerId}`, ids.saleB, workerBody(COMPANY_A)), 200);
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}/id-cards`, ids.saleB), 200);
  assert.equal(await call("GET", `/api/workers/${createdWorkerId}/id-card/front`, ids.saleB), 200);
  assert.equal(
    (await uploadMultipart("PUT", `/api/workers/${createdWorkerId}/id-card/front`, ids.saleB, validJpegBuffer, "image/jpeg", "f3.jpg")).status,
    200
  );
});
