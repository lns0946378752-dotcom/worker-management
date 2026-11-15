import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import bcrypt from "bcryptjs";

import { HttpError } from "../utils/http-error.js";
import { verifyAccessToken } from "../utils/access-token.js";
import { registerSchema } from "../validators/schemas.js";
import type { AccountStatus } from "./access-policy.js";
import { createAuthService, type AccountStore } from "./auth-core.js";

const secret = "worker-management-test-secret-at-least-32-characters";
const originalSecret = process.env.JWT_SECRET;
before(() => {
  process.env.JWT_SECRET = secret;
});
after(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

const goodPassword = "Correct-Horse-9";
const passwordHash = bcrypt.hashSync(goodPassword, 4);

type Record = NonNullable<Awaited<ReturnType<AccountStore["findLoginRecord"]>>>;
function makeStore(record: Partial<Record> | null) {
  const created: { fullName: string; email: string; passwordHash: string }[] = [];
  const store: AccountStore = {
    async findLoginRecord() {
      return record
        ? { id: "id-1", fullName: "Test", email: "a@example.test", passwordHash, role: "sale", status: "approved", deletedAt: null, ...record }
        : null;
    },
    async emailExists() {
      return record !== null;
    },
    async createPendingAccount(input) {
      created.push(input);
      return "new-id";
    },
  };
  return { store, created };
}

test("registration creates a pending, role-less account and issues no token", async () => {
  const { store, created } = makeStore(null);
  const result = await createAuthService(store).registerUser({ fullName: "  Nguyen A ", email: "New@Example.Test", password: goodPassword });

  assert.equal(result.user.status, "pending");
  assert.notEqual(result.user.role, "admin");
  assert.equal("token" in result, false);
  assert.equal(created.length, 1);
  assert.equal(created[0].email, "new@example.test");
  assert.notEqual(created[0].passwordHash, goodPassword);
  assert.equal(await bcrypt.compare(goodPassword, created[0].passwordHash), true);
});

test("a role or status sent in the registration body can never reach the store", async () => {
  const parsed = registerSchema.parse({
    fullName: "Eve",
    email: "eve@example.test",
    password: goodPassword,
    role: "admin",
    status: "approved",
  });
  assert.deepEqual(Object.keys(parsed).sort(), ["email", "fullName", "password"]);

  const { store, created } = makeStore(null);
  const result = await createAuthService(store).registerUser({ ...parsed, role: "admin", status: "approved" } as never);
  assert.equal(result.user.role, "user");
  assert.equal(result.user.status, "pending");
  assert.deepEqual(Object.keys(created[0]).sort(), ["email", "fullName", "passwordHash"]);
});

test("registering an existing email is a conflict", async () => {
  const { store } = makeStore({});
  await assert.rejects(
    createAuthService(store).registerUser({ fullName: "X", email: "a@example.test", password: goodPassword }),
    (error: HttpError) => error.statusCode === 409
  );
});

test("unknown account and wrong password give the identical response", async () => {
  const unknown = await createAuthService(makeStore(null).store).loginUser({ email: "x@example.test", password: goodPassword }).catch((e: HttpError) => e);
  const wrong = await createAuthService(makeStore({}).store).loginUser({ email: "a@example.test", password: "wrong-password" }).catch((e: HttpError) => e);
  assert.ok(unknown instanceof HttpError && wrong instanceof HttpError);
  assert.equal(unknown.statusCode, 401);
  assert.equal(wrong.statusCode, 401);
  assert.equal(unknown.message, wrong.message);
});

test("account state is never revealed to a caller with the wrong password", async () => {
  for (const status of ["pending", "rejected", "disabled"] as AccountStatus[]) {
    const error = await createAuthService(makeStore({ status }).store).loginUser({ email: "a@example.test", password: "wrong-password" }).catch((e: HttpError) => e);
    assert.equal((error as HttpError).statusCode, 401, status);
  }
});

test("pending, rejected, disabled and deleted accounts get a clear message and no token", async () => {
  const cases: [Partial<Record>, string][] = [
    [{ status: "pending" }, "chờ Admin duyệt"],
    [{ status: "rejected" }, "bị từ chối"],
    [{ status: "disabled" }, "bị khóa"],
    [{ status: "approved", deletedAt: new Date() }, "bị khóa"],
  ];
  for (const [record, text] of cases) {
    const result = await createAuthService(makeStore(record).store)
      .loginUser({ email: "a@example.test", password: goodPassword })
      .then(() => null, (e: HttpError) => e);
    assert.equal(result?.statusCode, 403);
    assert.ok(result?.message.includes(text), result?.message);
  }
});

test("a legacy user-role account cannot sign in to internal features", async () => {
  const result = await createAuthService(makeStore({ role: "user", status: "approved" }).store)
    .loginUser({ email: "a@example.test", password: goodPassword })
    .then(() => null, (e: HttpError) => e);
  assert.equal(result?.statusCode, 403);
});

test("an approved account with the right password receives a session token", async () => {
  const result = await createAuthService(makeStore({ role: "admin" }).store).loginUser({ email: "A@Example.Test", password: goodPassword });
  assert.equal(result.user.role, "admin");
  assert.equal(result.user.hasWorkerListGrant, false);
  assert.equal(verifyAccessToken(result.token).sub, "id-1");
});

test("loginUser returns hasWorkerListGrant only for approved nvvp accounts with an active grant", async () => {
  const grantedNvvp = await createAuthService(makeStore({ role: "nvvp", hasWorkerListGrant: true }).store).loginUser({
    email: "a@example.test",
    password: goodPassword,
  });
  assert.equal(grantedNvvp.user.role, "nvvp");
  assert.equal(grantedNvvp.user.hasWorkerListGrant, true);

  const ungrantedNvvp = await createAuthService(makeStore({ role: "nvvp", hasWorkerListGrant: false }).store).loginUser({
    email: "a@example.test",
    password: goodPassword,
  });
  assert.equal(ungrantedNvvp.user.role, "nvvp");
  assert.equal(ungrantedNvvp.user.hasWorkerListGrant, false);

  const sale = await createAuthService(makeStore({ role: "sale", hasWorkerListGrant: true }).store).loginUser({
    email: "a@example.test",
    password: goodPassword,
  });
  assert.equal(sale.user.role, "sale");
  assert.equal(sale.user.hasWorkerListGrant, false);
});
