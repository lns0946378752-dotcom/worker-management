import { QueryTypes, type Transaction } from "sequelize";

import { sequelize } from "../config/database.js";
import { HttpError } from "../utils/http-error.js";
import type { AccessState, AccountStatus } from "./access-policy.js";

type Row = Record<string, unknown>;

const requiredTables = [
  "worker_list_grants",
  "worker_profiles",
  "worker_profile_files",
  "audit_logs",
] as const;

let schemaReady = false;

export async function select<T extends Row = Row>(sql: string, replacements: Row = {}, transaction?: Transaction): Promise<T[]> {
  return sequelize.query<T>(sql, { replacements: replacements as never, transaction, type: QueryTypes.SELECT });
}

export async function execute(sql: string, replacements: Row = {}, transaction?: Transaction): Promise<void> {
  await sequelize.query(sql, { replacements: replacements as never, transaction, type: QueryTypes.RAW });
}

/**
 * Fails closed with 503 while migration 001 has not been applied, so no account is ever
 * authorized from a schema that cannot express approval status or assignments.
 */
export async function ensureSchemaReady(): Promise<void> {
  if (schemaReady) return;

  const columns = await select<{ name: string }>(
    "SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('status', 'deleted_at')"
  );
  const workerColumns = await select<{ name: string }>(
    "SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'worker_profiles' AND COLUMN_NAME = 'nvvp_user_id'"
  );
  const tables = await select<{ name: string }>(
    "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME IN ('worker_list_grants', 'worker_profiles', 'worker_profile_files', 'audit_logs')"
  );

  if (columns.length < 2 || tables.length < requiredTables.length || workerColumns.length < 1) {
    throw new HttpError(503, "Cơ sở dữ liệu chưa được cập nhật cho hệ thống phân quyền. Vui lòng liên hệ quản trị viên.");
  }

  schemaReady = true;
}

const lower = (value: unknown) => String(value).toLowerCase();

export type LoginRecord = {
  id: string;
  fullName: string;
  email: string;
  passwordHash: string;
  role: string;
  status: AccountStatus;
  deletedAt: Date | null;
  hasWorkerListGrant: boolean;
};

async function hasActiveWorkerListGrant(id: string, role: string, status: AccountStatus, deletedAt: Date | null): Promise<boolean> {
  if (status !== "approved" || deletedAt !== null || role !== "nvvp") {
    return false;
  }
  const grants = await select("SELECT 1 AS found FROM dbo.worker_list_grants WHERE user_id = :id AND revoked_at IS NULL", { id });
  return grants.length > 0;
}

export async function findLoginRecord(email: string): Promise<LoginRecord | null> {
  await ensureSchemaReady();
  const [row] = await select(
    "SELECT id, full_name, email, password_hash, role, status, deleted_at FROM dbo.users WHERE email = :email",
    { email }
  );
  if (!row) return null;
  const id = lower(row.id);
  const role = String(row.role);
  const status = row.status as AccountStatus;
  const deletedAt = (row.deleted_at as Date | null) ?? null;
  return {
    id,
    fullName: String(row.full_name),
    email: String(row.email),
    passwordHash: String(row.password_hash),
    role,
    status,
    deletedAt,
    hasWorkerListGrant: await hasActiveWorkerListGrant(id, role, status, deletedAt),
  };
}

export async function createPendingAccount(input: { fullName: string; email: string; passwordHash: string }) {
  await ensureSchemaReady();
  const [row] = await select(
    "INSERT INTO dbo.users (full_name, email, password_hash, role, status) OUTPUT INSERTED.id VALUES (:fullName, :email, :passwordHash, 'user', 'pending')",
    input
  );
  return lower(row.id);
}

export async function emailExists(email: string): Promise<boolean> {
  await ensureSchemaReady();
  const rows = await select("SELECT 1 AS found FROM dbo.users WHERE email = :email", { email });
  return rows.length > 0;
}

export async function loadAccessState(userId: string): Promise<AccessState | null> {
  await ensureSchemaReady();
  const [row] = await select(
    "SELECT id, email, full_name, role, status, deleted_at FROM dbo.users WHERE id = :userId",
    { userId }
  );
  if (!row) return null;

  const role = String(row.role);
  const status = row.status as AccountStatus;
  const id = lower(row.id);
  const deletedAt = (row.deleted_at as Date | null) ?? null;

  return {
    id,
    email: String(row.email),
    fullName: String(row.full_name),
    role,
    status,
    deletedAt,
    hasWorkerListGrant: await hasActiveWorkerListGrant(id, role, status, deletedAt),
  };
}
