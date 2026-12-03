import assert from "node:assert/strict";
import test from "node:test";

import { ForeignKeyConstraintError } from "sequelize";

import {
  adminUserListQuerySchema,
  companySchema,
  isAtLeastAge,
  listQuerySchema,
  loginSchema,
  registerSchema,
  uuidParam,
  workerProfileSchema,
} from "./schemas.js";
import { validateBody } from "../middleware/validate.js";
import {
  escapeCompanyLike,
  isCompanyForeignKeyError,
  normalizeOptionalCompanyText,
} from "../services/company-service.js";
import { HttpError } from "../utils/http-error.js";
import { getVietnamDateUtcBounds, getVietnamTodayDateString } from "../utils/vietnam-date.js";

test("identifiers accept SQL Server GUIDs (not RFC 4122 versions) and reject malformed values", () => {
  for (const value of ["2f9d3a10-0b4e-f011-8c3d-00155d01aa01", "5C2E1F21-9A4B-F011-A8C4-0A0027000011", "11111111-1111-1111-1111-111111111111"]) {
    assert.equal(uuidParam.safeParse(value).success, true, value);
  }
  for (const value of ["not-a-uuid", "", "a0000000-0000-4000-8000-00000000000g", "a0000000-0000-4000-8000-0000000000011"]) {
    assert.equal(uuidParam.safeParse(value).success, false, value);
  }
});

test("registration rejects a weak password", () => {
  const result = registerSchema.safeParse({
    fullName: "Test User",
    email: "test@example.com",
    password: "short",
  });
  assert.equal(result.success, false);
});

test("registration rejects a password exceeding bcrypt's UTF-8 byte limit", () => {
  const result = registerSchema.safeParse({
    fullName: "Test User",
    email: "test@example.com",
    password: "á".repeat(37),
  });
  assert.equal(result.success, false);
});

test("registration normalizes surrounding whitespace", () => {
  const result = registerSchema.parse({
    fullName: "  Test User  ",
    email: "  test@example.com  ",
    password: "long-enough-password",
  });
  assert.equal(result.fullName, "Test User");
  assert.equal(result.email, "test@example.com");
});

test("list query applies defaults, accepts filter parameters and rejects excessive page sizes or invalid UUIDs", () => {
  const parsed = listQuerySchema.parse({});
  assert.equal(parsed.page, 1);
  assert.equal(parsed.pageSize, 10);

  const withFilters = listQuerySchema.parse({
    page: "2",
    pageSize: "20",
    search: "  Nguyen Van A  ",
    companyId: "2f9d3a10-0b4e-f011-8c3d-00155d01aa01",
    centerName: "  Trung tam Bac Ninh  ",
    saleUserId: "5C2E1F21-9A4B-F011-A8C4-0A0027000011",
    nvvpUserId: "2f9d3a10-0b4e-f011-8c3d-00155d01aa02",
    scope: "mine",
  });
  assert.equal(withFilters.page, 2);
  assert.equal(withFilters.pageSize, 20);
  assert.equal(withFilters.search, "Nguyen Van A");
  assert.equal(withFilters.companyId, "2f9d3a10-0b4e-f011-8c3d-00155d01aa01");
  assert.equal(withFilters.centerName, "Trung tam Bac Ninh");
  assert.equal(withFilters.saleUserId, "5C2E1F21-9A4B-F011-A8C4-0A0027000011");
  assert.equal(withFilters.nvvpUserId, "2f9d3a10-0b4e-f011-8c3d-00155d01aa02");
  assert.equal(withFilters.scope, "mine");
  assert.equal(listQuerySchema.parse({ scope: "all" }).scope, "all");
  assert.equal(listQuerySchema.parse({ unassigned: "true" }).unassigned, true);
  assert.equal(listQuerySchema.parse({ unassigned: "false" }).unassigned, false);
  assert.equal(listQuerySchema.parse({}).unassigned, undefined);
  assert.equal(listQuerySchema.parse({ createdDate: "2026-11-30" }).createdDate, "2026-11-30");
  assert.equal(listQuerySchema.parse({}).createdDate, undefined);

  assert.equal(listQuerySchema.safeParse({ pageSize: "1000" }).success, false);
  assert.equal(listQuerySchema.safeParse({ companyId: "bad-guid" }).success, false);
  assert.equal(listQuerySchema.safeParse({ saleUserId: "bad-guid" }).success, false);
  assert.equal(listQuerySchema.safeParse({ nvvpUserId: "bad-guid" }).success, false);
  assert.equal(listQuerySchema.safeParse({ unassigned: "yes" }).success, false);
  assert.equal(listQuerySchema.safeParse({ createdDate: "2026-02-30" }).success, false);
  assert.equal(listQuerySchema.safeParse({ createdDate: "2026-13-01" }).success, false);
  assert.equal(listQuerySchema.safeParse({ createdDate: "30-11-2026" }).success, false);
  assert.equal(listQuerySchema.safeParse({ createdDate: "not-a-date" }).success, false);
  assert.equal(listQuerySchema.safeParse({ scope: "global" }).success, false);
});

test("Vietnam UTC+7 date helpers compute exact 00:00 and 23:59:59.999 day boundaries", () => {
  // 2026-11-29 23:59:59.999 +07:00 == 2026-11-29T16:59:59.999Z -> still 2026-11-29 in VN
  assert.equal(getVietnamTodayDateString(new Date("2026-11-29T16:59:59.999Z")), "2026-11-29");
  // 2026-11-30 00:00:00.000 +07:00 == 2026-11-29T17:00:00.000Z -> starts 2026-11-30 in VN
  assert.equal(getVietnamTodayDateString(new Date("2026-11-29T17:00:00.000Z")), "2026-11-30");
  // 2026-11-30 23:59:59.999 +07:00 == 2026-11-30T16:59:59.999Z -> still 2026-11-30 in VN
  assert.equal(getVietnamTodayDateString(new Date("2026-11-30T16:59:59.999Z")), "2026-11-30");
  // 2026-12-01 00:00:00.000 +07:00 == 2026-11-30T17:00:00.000Z -> rolls over to 2026-12-01 in VN
  assert.equal(getVietnamTodayDateString(new Date("2026-11-30T17:00:00.000Z")), "2026-12-01");

  assert.deepEqual(getVietnamDateUtcBounds("2026-11-30"), {
    startUtc: "2026-11-29T17:00:00.000",
    endUtcExclusive: "2026-11-30T17:00:00.000",
  });
  assert.deepEqual(getVietnamDateUtcBounds("2027-01-01"), {
    startUtc: "2026-12-31T17:00:00.000",
    endUtcExclusive: "2027-01-01T17:00:00.000",
  });
  assert.deepEqual(getVietnamDateUtcBounds("2028-02-29"), {
    startUtc: "2028-02-28T17:00:00.000",
    endUtcExclusive: "2028-02-29T17:00:00.000",
  });
  assert.throws(() => getVietnamDateUtcBounds("2026-02-30"));
  assert.throws(() => getVietnamDateUtcBounds("invalid"));
});

test("adminUserListQuerySchema accepts pending/approved/rejected/disabled/deleted and rejects invalid status", () => {
  for (const status of ["pending", "approved", "rejected", "disabled", "deleted"]) {
    assert.equal(adminUserListQuerySchema.parse({ status }).status, status);
  }
  assert.equal(adminUserListQuerySchema.parse({}).status, undefined);
  assert.equal(adminUserListQuerySchema.safeParse({ status: "active" }).success, false);
  assert.equal(adminUserListQuerySchema.safeParse({ status: "unknown" }).success, false);
});

test("workerProfileSchema validates optional/nullable nvvpUserId GUID", () => {
  const base = {
    fullName: "Nguyen Van A",
    dateOfBirth: "1995-05-20",
    phone: "0901234567",
    gender: "male" as const,
  };
  assert.equal(workerProfileSchema.safeParse({ ...base, nvvpUserId: "2f9d3a10-0b4e-f011-8c3d-00155d01aa01" }).success, true);
  assert.equal(workerProfileSchema.safeParse({ ...base, nvvpUserId: null }).success, true);
  assert.equal(workerProfileSchema.safeParse({ ...base, nvvpUserId: "not-a-guid" }).success, false);
});

test("company input requires non-whitespace name/district and enforces max lengths", () => {
  assert.equal(companySchema.safeParse({ name: "Example Co." }).success, false);
  assert.equal(companySchema.safeParse({ name: "   ", district: "Biên Hòa" }).success, false);
  assert.equal(companySchema.safeParse({ name: "Example Co.", district: "   " }).success, false);
  assert.equal(companySchema.safeParse({ name: "a".repeat(161), district: "Biên Hòa" }).success, false);
  assert.equal(companySchema.safeParse({ name: "Example Co.", district: "a".repeat(121) }).success, false);
  assert.equal(
    companySchema.safeParse({ name: "Example Co.", district: "Biên Hòa", address: "a".repeat(241) }).success,
    false
  );
  assert.equal(
    companySchema.safeParse({ name: "Example Co.", district: "Biên Hòa", contactName: "a".repeat(121) }).success,
    false
  );
  assert.equal(
    companySchema.safeParse({ name: "Example Co.", district: "Biên Hòa", contactPhone: "1".repeat(31) }).success,
    false
  );
  assert.equal(
    companySchema.safeParse({
      name: "  Example Co.  ",
      district: "  Biên Hòa ",
      address: null,
      contactName: null,
      contactPhone: null,
    }).success,
    true
  );
});

test("company helpers escape SQL Server LIKE wildcards, normalize optional blanks to null, and detect FK errors", () => {
  assert.equal(escapeCompanyLike("100%_test[a]\\b"), "100\\%\\_test\\[a\\]\\\\b");

  assert.equal(normalizeOptionalCompanyText(undefined), null);
  assert.equal(normalizeOptionalCompanyText(null), null);
  assert.equal(normalizeOptionalCompanyText(""), null);
  assert.equal(normalizeOptionalCompanyText("   \t\n "), null);
  assert.equal(normalizeOptionalCompanyText("  KCN VSIP  "), "KCN VSIP");

  assert.equal(isCompanyForeignKeyError(new ForeignKeyConstraintError({})), true);
  assert.equal(isCompanyForeignKeyError({ parent: { number: 547 } }), true);
  assert.equal(isCompanyForeignKeyError({ original: { errors: [{ number: 547 }] } }), true);
  assert.equal(
    isCompanyForeignKeyError({
      message: 'The DELETE statement conflicted with the REFERENCE constraint "FK_audit_company".',
    }),
    true
  );
  assert.equal(isCompanyForeignKeyError({ parent: { number: 2627 }, message: "Violation of UNIQUE KEY" }), false);
  assert.equal(isCompanyForeignKeyError(null), false);
});

test("auth validation errors return clean UTF-8 Vietnamese messages without mojibake", () => {
  const runMiddleware = (schema: typeof registerSchema | typeof loginSchema, body: unknown) => {
    let captured: unknown;
    validateBody(schema)({ body } as never, {} as never, (err?: unknown) => {
      captured = err;
    });
    assert.ok(captured instanceof HttpError);
    assert.equal(captured.statusCode, 400);
    return captured.message;
  };

  assert.equal(
    runMiddleware(registerSchema, { fullName: "", email: "a@example.com", password: "password123" }),
    "Trường này không được để trống."
  );
  assert.equal(
    runMiddleware(registerSchema, { fullName: "Nguyen Van A", email: "invalid-email", password: "password123" }),
    "Vui lòng nhập địa chỉ email hợp lệ."
  );
  assert.equal(
    runMiddleware(registerSchema, { fullName: "Nguyen Van A", email: "a@example.com", password: "short" }),
    "Mật khẩu phải có ít nhất 8 ký tự."
  );
  assert.equal(
    runMiddleware(registerSchema, { fullName: "Nguyen Van A", email: "a@example.com", password: "á".repeat(37) }),
    "Mật khẩu không được vượt quá 72 byte."
  );
  assert.equal(
    runMiddleware(loginSchema, { email: "a@example.com", password: "" }),
    "Vui lòng nhập mật khẩu."
  );
  assert.equal(
    runMiddleware(loginSchema, { email: "bad", password: "secret" }),
    "Vui lòng nhập địa chỉ email hợp lệ."
  );
});

test("minimum age 16 check compares exact year, month, and day", () => {
  const refDate = new Date("2026-06-01T00:00:00Z");
  assert.equal(isAtLeastAge("2010-05-31", 16, refDate), true);
  assert.equal(isAtLeastAge("2010-06-01", 16, refDate), true);
  assert.equal(isAtLeastAge("2010-06-02", 16, refDate), false);
  assert.equal(isAtLeastAge("2010-12-31", 16, refDate), false);
  assert.equal(isAtLeastAge("2008-02-29", 16, new Date("2024-02-28T00:00:00Z")), false);
  assert.equal(isAtLeastAge("2008-02-29", 16, new Date("2024-02-29T00:00:00Z")), true);

  // Tomorrow minus 16 years is 1 day too young on workerProfileSchema
  const now = new Date();
  const tomorrowMinus16 = new Date(Date.UTC(now.getUTCFullYear() - 16, now.getUTCMonth(), now.getUTCDate() + 1))
    .toISOString()
    .slice(0, 10);
  const todayMinus16 = new Date(Date.UTC(now.getUTCFullYear() - 16, now.getUTCMonth(), now.getUTCDate()))
    .toISOString()
    .slice(0, 10);

  const tooYoung = workerProfileSchema.safeParse({
    fullName: "Nguyen Van Tre",
    dateOfBirth: tomorrowMinus16,
    phone: "0901234567",
    gender: "male",
  });
  assert.equal(tooYoung.success, false);

  const exact16 = workerProfileSchema.safeParse({
    fullName: "Nguyen Van Du",
    dateOfBirth: todayMinus16,
    phone: "0901234567",
    gender: "male",
  });
  assert.equal(exact16.success, true);
});
