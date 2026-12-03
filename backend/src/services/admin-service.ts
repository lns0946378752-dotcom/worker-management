import type { Transaction } from "sequelize";

import { sequelize } from "../config/database.js";
import { HttpError } from "../utils/http-error.js";
import { getVietnamDateUtcBounds, getVietnamTodayDateString } from "../utils/vietnam-date.js";
import { ensureSchemaReady, execute, select } from "./access-repository.js";
import {
  guardAdminChange,
  isActiveAccount,
  isBusinessRole,
  type AccessState,
  type AccountStatus,
} from "./access-policy.js";
import type { AdminService } from "../routes/admin-routes.js";

type Target = { id: string; email: string; role: string; status: AccountStatus; deletedAt: Date | null };
type AuditAction =
  | "account_approved"
  | "account_rejected"
  | "account_disabled"
  | "account_deleted"
  | "role_changed"
  | "worker_list_granted"
  | "worker_list_revoked";

const lower = (value: unknown) => String(value).toLowerCase();

async function inTransaction<T>(work: (transaction: Transaction) => Promise<T>): Promise<T> {
  await ensureSchemaReady();
  return sequelize.transaction(work);
}

/** Audit details hold only role/status/reason codes; never credentials, tokens, ID numbers or bank data. */
async function audit(
  transaction: Transaction,
  actor: AccessState,
  action: AuditAction,
  target: Target | null,
  details: Record<string, string> | null,
  companyId: string | null = null
) {
  await execute(
    `INSERT INTO dbo.audit_logs (actor_user_id, actor_email, action, target_user_id, target_email, company_id, details)
     VALUES (:actorId, :actorEmail, :action, :targetId, :targetEmail, :companyId, :details)`,
    {
      actorId: actor.id,
      actorEmail: actor.email,
      action,
      targetId: target?.id ?? null,
      targetEmail: target?.email ?? null,
      companyId,
      details: details ? JSON.stringify(details) : null,
    },
    transaction
  );
}

async function lockTarget(transaction: Transaction, id: string): Promise<Target> {
  const [row] = await select(
    "SELECT id, email, role, status, deleted_at FROM dbo.users WITH (UPDLOCK, HOLDLOCK) WHERE id = :id",
    { id },
    transaction
  );
  if (!row) throw new HttpError(404, "Không tìm thấy tài khoản.");
  return {
    id: lower(row.id),
    email: String(row.email),
    role: String(row.role),
    status: row.status as AccountStatus,
    deletedAt: (row.deleted_at as Date | null) ?? null,
  };
}

async function countActiveAdmins(transaction: Transaction): Promise<number> {
  const [row] = await select(
    "SELECT COUNT(*) AS total FROM dbo.users WITH (UPDLOCK, HOLDLOCK) WHERE role = 'admin' AND status = 'approved' AND deleted_at IS NULL",
    {},
    transaction
  );
  return Number(row.total);
}

async function revokeGrant(transaction: Transaction, actor: AccessState, target: Target, reason: string) {
  const rows = await select(
    "SELECT id FROM dbo.worker_list_grants WITH (UPDLOCK) WHERE user_id = :id AND revoked_at IS NULL",
    { id: target.id },
    transaction
  );
  if (rows.length === 0) return;

  await execute(
    "UPDATE dbo.worker_list_grants SET revoked_at = SYSUTCDATETIME(), revoked_by = :actorId WHERE user_id = :id AND revoked_at IS NULL",
    { id: target.id, actorId: actor.id },
    transaction
  );
  await audit(transaction, actor, "worker_list_revoked", target, { reason });
}

function refuse(result: { allowed: boolean; reason?: string }) {
  if (!result.allowed) throw new HttpError(409, result.reason ?? "Thao tác không được phép.");
}

const statusAction: Record<string, AuditAction> = {
  approved: "account_approved",
  rejected: "account_rejected",
  disabled: "account_disabled",
};

export const adminService: AdminService = {
  async overview() {
    await ensureSchemaReady();
    const todayDate = getVietnamTodayDateString();
    const { startUtc, endUtcExclusive } = getVietnamDateUtcBounds(todayDate);
    const [row] = await select(
      `SELECT
         (SELECT COUNT(*) FROM dbo.worker_profiles WHERE deleted_at IS NULL) AS workers_total,
         (SELECT COUNT(*) FROM dbo.worker_profiles
          WHERE deleted_at IS NULL
            AND created_at >= CAST(:todayStartUtc AS DATETIME2(3))
            AND created_at < CAST(:todayEndUtcExclusive AS DATETIME2(3))) AS workers_new_today,
         (SELECT COUNT(*) FROM dbo.users WHERE deleted_at IS NULL AND status = 'pending') AS accounts_pending,
         (SELECT COUNT(*) FROM dbo.users WHERE deleted_at IS NULL AND status = 'approved') AS accounts_active,
         (SELECT COUNT(*) FROM dbo.companies) AS companies`,
      { todayStartUtc: startUtc, todayEndUtcExclusive: endUtcExclusive }
    );
    return {
      workers: { total: Number(row.workers_total), newToday: Number(row.workers_new_today), todayDate },
      accounts: { pending: Number(row.accounts_pending), active: Number(row.accounts_active) },
      companies: Number(row.companies),
    };
  },

  async listUsers(status) {
    await ensureSchemaReady();
    const users = await select(
      `SELECT TOP (200) id, full_name, email, role, status, created_at, deleted_at,
              CASE WHEN EXISTS (SELECT 1 FROM dbo.worker_list_grants g WHERE g.user_id = u.id AND g.revoked_at IS NULL) THEN 1 ELSE 0 END AS has_grant
       FROM dbo.users u
       WHERE (
         :status IS NULL
         OR (:status = 'deleted' AND u.deleted_at IS NOT NULL)
         OR (:status <> 'deleted' AND u.deleted_at IS NULL AND u.status = :status)
       )
       ORDER BY u.created_at DESC`,
      { status: status ?? null }
    );
    return users.map((row) => {
      const id = lower(row.id);
      return {
        id,
        fullName: String(row.full_name),
        email: String(row.email),
        role: String(row.role),
        status: String(row.status),
        createdAt: row.created_at,
        deletedAt: row.deleted_at ?? null,
        hasWorkerListGrant: Number(row.has_grant) === 1,
      };
    });
  },

  async listAuditLogs() {
    await ensureSchemaReady();
    return select(
      "SELECT TOP (200) id, actor_email, action, target_email, company_id, details, created_at FROM dbo.audit_logs ORDER BY id DESC"
    );
  },

  async applyChange(actor, targetId, change) {
    return inTransaction(async (transaction) => {
      const target = await lockTarget(transaction, targetId);
      if (target.deletedAt) throw new HttpError(409, "Tài khoản đã bị xóa.");

      if (change.role !== undefined && change.status === undefined && target.status !== "approved") {
        throw new HttpError(409, "Chỉ phân quyền cho tài khoản đã được duyệt. Hãy duyệt tài khoản trước.");
      }

      const nextRole = change.role ?? target.role;
      const nextStatus = change.status ?? target.status;
      if (nextStatus === "approved" && !isBusinessRole(nextRole)) {
        throw new HttpError(400, "Cần chọn vai trò (admin, sale hoặc nvvp) trước khi duyệt.");
      }

      const roleChanged = nextRole !== target.role;
      const statusChanged = nextStatus !== target.status;
      if (!roleChanged && !statusChanged) return { id: target.id, role: target.role, status: target.status };

      const activeAdminCount = await countActiveAdmins(transaction);
      if (roleChanged) refuse(guardAdminChange({ actorId: actor.id, target, change: { type: "set-role", role: nextRole }, activeAdminCount }));
      if (statusChanged) refuse(guardAdminChange({ actorId: actor.id, target, change: { type: "set-status", status: nextStatus }, activeAdminCount }));

      await execute(
        `UPDATE dbo.users
         SET role = :role, status = :status,
             status_changed_at = CASE WHEN :statusChanged = 1 THEN SYSUTCDATETIME() ELSE status_changed_at END,
             approved_by = CASE WHEN :status = 'approved' AND :statusChanged = 1 THEN :actorId ELSE approved_by END,
             updated_at = SYSUTCDATETIME()
         WHERE id = :id`,
        { id: target.id, role: nextRole, status: nextStatus, statusChanged: statusChanged ? 1 : 0, actorId: actor.id },
        transaction
      );

      if (target.role === "nvvp" && (nextRole !== "nvvp" || nextStatus !== "approved")) {
        await revokeGrant(transaction, actor, target, "role_or_status_changed");
      }
      if (statusChanged) await audit(transaction, actor, statusAction[nextStatus], target, { from: target.status, to: nextStatus });
      if (roleChanged) await audit(transaction, actor, "role_changed", target, { from: target.role, to: nextRole });

      return { id: target.id, role: nextRole, status: nextStatus };
    });
  },

  async deleteAccount(actor, targetId) {
    return inTransaction(async (transaction) => {
      const target = await lockTarget(transaction, targetId);
      if (target.deletedAt) throw new HttpError(409, "Tài khoản đã bị xóa.");

      const activeAdminCount = await countActiveAdmins(transaction);
      refuse(guardAdminChange({ actorId: actor.id, target, change: { type: "delete" }, activeAdminCount }));

      await execute(
        "UPDATE dbo.users SET status = 'disabled', deleted_at = SYSUTCDATETIME(), status_changed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = :id",
        { id: target.id },
        transaction
      );
      await revokeGrant(transaction, actor, target, "account_deleted");
      await audit(transaction, actor, "account_deleted", target, { from: target.status });
      return { id: target.id };
    });
  },

  async grantWorkerList(actor, userId) {
    return inTransaction(async (transaction) => {
      const target = await lockTarget(transaction, userId);
      if (!isActiveAccount(target) || target.role !== "nvvp") {
        throw new HttpError(409, "Chỉ cấp quyền xem danh sách cho tài khoản NVVP đã được duyệt.");
      }

      const existing = await select(
        "SELECT id FROM dbo.worker_list_grants WITH (UPDLOCK, HOLDLOCK) WHERE user_id = :id AND revoked_at IS NULL",
        { id: target.id },
        transaction
      );
      if (existing.length === 0) {
        await execute("INSERT INTO dbo.worker_list_grants (user_id, granted_by) VALUES (:id, :actorId)", { id: target.id, actorId: actor.id }, transaction);
        await audit(transaction, actor, "worker_list_granted", target, null);
      }
      return { id: target.id };
    });
  },

  async revokeWorkerList(actor, userId) {
    return inTransaction(async (transaction) => {
      const target = await lockTarget(transaction, userId);
      const existing = await select(
        "SELECT id FROM dbo.worker_list_grants WITH (UPDLOCK, HOLDLOCK) WHERE user_id = :id AND revoked_at IS NULL",
        { id: target.id },
        transaction
      );
      if (existing.length === 0) throw new HttpError(404, "Tài khoản này chưa có quyền xem danh sách.");

      await revokeGrant(transaction, actor, target, "admin_revoked");
      return { id: target.id };
    });
  },
};
