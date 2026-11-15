import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import jwt from "jsonwebtoken";

import { HttpError } from "../utils/http-error.js";
import { signAccessToken } from "../utils/access-token.js";
import type { AccessState } from "../services/access-policy.js";
import { createAuthenticate, requireRole } from "./auth-core.js";

const secret = "worker-management-test-secret-at-least-32-characters";
const originalSecret = process.env.JWT_SECRET;
before(() => {
  process.env.JWT_SECRET = secret;
});
after(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

const users = new Map<string, AccessState>();
function setUser(id: string, patch: Partial<AccessState> = {}) {
  users.set(id, {
    id,
    email: `${id}@example.test`,
    fullName: id,
    role: "admin",
    status: "approved",
    deletedAt: null,
    hasWorkerListGrant: false,
    ...patch,
  });
}

const authenticate = createAuthenticate(async (id) => users.get(id) ?? null);

async function run(token?: string) {
  const request = { header: (name: string) => (name === "authorization" && token ? `Bearer ${token}` : undefined) } as never;
  let outcome: unknown;
  await authenticate(request, {} as never, (error?: unknown) => {
    outcome = error;
  });
  return { error: outcome as HttpError | undefined, auth: (request as { auth?: AccessState }).auth };
}

test("approved active account is authenticated with state read from the database", async () => {
  setUser("u1", { role: "nvvp", hasWorkerListGrant: true });
  const { error, auth } = await run(signAccessToken({ id: "u1", email: "u1@example.test" }));
  assert.equal(error, undefined);
  assert.equal(auth?.role, "nvvp");
  assert.equal(auth?.hasWorkerListGrant, true);
});

test("an approved account holding the removed manager role is refused with 403", async () => {
  setUser("legacy-mgr", { role: "manager" });
  const { error, auth } = await run(signAccessToken({ id: "legacy-mgr", email: "m@example.test" }));
  assert.equal(error?.statusCode, 403);
  assert.equal(auth, undefined);
});

test("a missing token is rejected", async () => {
  assert.equal((await run()).error?.statusCode, 401);
});

test("an old JWT stops working once the account is pending, rejected or disabled", async () => {
  const token = signAccessToken({ id: "u2", email: "u2@example.test" });
  for (const status of ["pending", "rejected", "disabled"] as const) {
    setUser("u2", { status });
    const { error, auth } = await run(token);
    assert.equal(error?.statusCode, 403, status);
    assert.equal(auth, undefined);
  }
});

test("an old JWT stops working after soft delete or removal", async () => {
  const token = signAccessToken({ id: "u3", email: "u3@example.test" });
  setUser("u3", { status: "disabled", deletedAt: new Date() });
  assert.equal((await run(token)).error?.statusCode, 401);
  users.delete("u3");
  assert.equal((await run(token)).error?.statusCode, 401);
});

test("legacy user role is rejected even when approved", async () => {
  setUser("u4", { role: "user" });
  assert.equal((await run(signAccessToken({ id: "u4", email: "u4@example.test" }))).error?.statusCode, 403);
});

test("a demotion applies on the very next request", async () => {
  setUser("u5", { role: "admin" });
  const token = signAccessToken({ id: "u5", email: "u5@example.test" });
  const adminOnly = requireRole("admin");
  const check = async () => {
    const { auth } = await run(token);
    let outcome: unknown;
    adminOnly({ auth } as never, {} as never, (error?: unknown) => {
      outcome = error;
    });
    return outcome as HttpError | undefined;
  };

  assert.equal(await check(), undefined);
  setUser("u5", { role: "sale" });
  assert.equal((await check())?.statusCode, 403);
});

test("role claims inside the JWT are ignored", async () => {
  setUser("u6", { role: "sale" });
  const forged = jwt.sign({ email: "u6@example.test", role: "admin" }, secret, {
    subject: "u6",
    issuer: "worker-management",
    audience: "worker-management-web",
    expiresIn: "1h",
    algorithm: "HS256",
  });
  assert.equal((await run(forged)).auth?.role, "sale");
});

test("a database that is not migrated fails closed instead of granting access", async () => {
  const failing = createAuthenticate(async () => {
    throw new HttpError(503, "schema not ready");
  });
  let outcome: unknown;
  const request = { header: () => `Bearer ${signAccessToken({ id: "u7", email: "u7@example.test" })}` } as never;
  await failing(request, {} as never, (error?: unknown) => {
    outcome = error;
  });
  assert.equal((outcome as HttpError).statusCode, 503);
  assert.equal((request as { auth?: unknown }).auth, undefined);
});
