import { sequelize } from "../config/database.js";
import { ensureSchemaReady, execute, select } from "./access-repository.js";
import type { WorkerIdCardsStatus, WorkerService } from "../routes/worker-routes.js";
import {
  generateStorageKey,
  processIdCardCleanupQueue,
  readIdCardFile,
  removeIdCardFileQuietly,
  tryDeleteReplacedIdCardFile,
  writeIdCardFile,
  type IdCardMimeType,
  type IdCardSide,
} from "../utils/id-card-storage.js";

const lower = (value: unknown) => (value === null || value === undefined ? null : String(value).toLowerCase());
const nullable = (value: unknown) => (value === undefined || value === "" ? null : value);
const dateOnly = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : (value ?? null));
const escapeLike = (value: string) => value.replace(/[\\%_[\]]/g, "\\$&");

export const workerService: WorkerService = {
  async list(scope, page, pageSize, filters = {}) {
    await ensureSchemaReady();
    if (scope !== null && !scope.saleUserId) return { items: [], total: 0 };

    const searchPattern = filters.search ? `%${escapeLike(filters.search)}%` : null;
    const centerPattern = filters.centerName ? `%${escapeLike(filters.centerName)}%` : null;
    const companyId = filters.companyId ? filters.companyId.toLowerCase() : null;
    const filterSaleUserId = scope === null && filters.saleUserId ? filters.saleUserId.toLowerCase() : null;

    const filter = {
      all: scope === null ? 1 : 0,
      saleUserId: scope === null ? null : scope.saleUserId.toLowerCase(),
      searchPattern,
      centerPattern,
      companyId,
      filterSaleUserId,
    };

    const whereClause = `
      WHERE w.deleted_at IS NULL
        AND (:all = 1 OR w.sale_user_id = :saleUserId)
        AND (:searchPattern IS NULL OR w.full_name LIKE :searchPattern ESCAPE '\\' OR w.phone LIKE :searchPattern ESCAPE '\\')
        AND (:companyId IS NULL OR w.company_id = :companyId)
        AND (:centerPattern IS NULL OR w.center_name LIKE :centerPattern ESCAPE '\\')
        AND (:filterSaleUserId IS NULL OR w.sale_user_id = :filterSaleUserId)
    `;

    const [{ total }] = await select(
      `SELECT COUNT(*) AS total FROM dbo.worker_profiles w ${whereClause}`,
      filter
    );
    const rows = await select(
      `SELECT w.id, w.full_name, w.date_of_birth, w.phone, w.gender, w.center_name, w.company_id, c.name AS company_name,
              w.sale_user_id, s.full_name AS sale_full_name, w.created_at
       FROM dbo.worker_profiles w
       LEFT JOIN dbo.companies c ON c.id = w.company_id
       LEFT JOIN dbo.users s ON s.id = w.sale_user_id
       ${whereClause}
       ORDER BY w.created_at DESC, w.id ASC OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY`,
      { ...filter, offset: (page - 1) * pageSize, limit: pageSize }
    );

    return {
      total: Number(total),
      items: rows.map((row) => ({
        id: lower(row.id),
        fullName: row.full_name,
        dateOfBirth: dateOnly(row.date_of_birth),
        phone: row.phone,
        gender: row.gender,
        centerName: row.center_name,
        companyId: lower(row.company_id),
        companyName: row.company_name,
        saleUserId: lower(row.sale_user_id),
        saleFullName: (row.sale_full_name as string | null) ?? null,
        createdAt: row.created_at,
      })),
    };
  },

  async listSales() {
    await ensureSchemaReady();
    const rows = await select(
      `SELECT id, full_name, email
       FROM dbo.users
       WHERE role = 'sale' AND status = 'approved' AND deleted_at IS NULL
       ORDER BY full_name ASC, email ASC`
    );
    return rows.map((row) => ({
      id: lower(row.id) as string,
      fullName: String(row.full_name),
      email: String(row.email),
    }));
  },

  async getScope(id) {
    await ensureSchemaReady();
    const [row] = await select("SELECT company_id, sale_user_id FROM dbo.worker_profiles WHERE id = :id AND deleted_at IS NULL", { id });
    return row ? { companyId: lower(row.company_id), saleUserId: lower(row.sale_user_id) } : null;
  },

  async getById(id) {
    await ensureSchemaReady();
    const [row] = await select("SELECT * FROM dbo.worker_profiles WHERE id = :id AND deleted_at IS NULL", { id });
    if (!row) return null;
    const idCards = await this.getIdCardsStatus(id);
    return {
      id: lower(row.id),
      fullName: row.full_name,
      dateOfBirth: dateOnly(row.date_of_birth),
      phone: row.phone,
      gender: row.gender,
      saleUserId: lower(row.sale_user_id),
      centerName: row.center_name,
      companyId: lower(row.company_id),
      insuranceNumber: row.insurance_number,
      insuranceNote: row.insurance_note,
      nationalId: row.national_id,
      idIssueDate: dateOnly(row.id_issue_date),
      idIssuePlace: row.id_issue_place,
      permanentAddress: row.permanent_address,
      bankName: row.bank_name,
      bankAccountNumber: row.bank_account_number,
      note: row.note,
      createdBy: lower(row.created_by),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      idCards,
    };
  },

  async create(createdBy, input, saleUserId) {
    await ensureSchemaReady();
    const [row] = await select(
      `INSERT INTO dbo.worker_profiles
         (full_name, date_of_birth, phone, gender, sale_user_id, center_name, company_id, insurance_number, insurance_note,
          national_id, id_issue_date, id_issue_place, permanent_address, bank_name, bank_account_number, note, created_by)
       OUTPUT INSERTED.id
       VALUES (:fullName, :dateOfBirth, :phone, :gender, :saleUserId, :centerName, :companyId, :insuranceNumber, :insuranceNote,
               :nationalId, :idIssueDate, :idIssuePlace, :permanentAddress, :bankName, :bankAccountNumber, :note, :createdBy)`,
      {
        fullName: input.fullName,
        dateOfBirth: input.dateOfBirth,
        phone: input.phone,
        gender: input.gender,
        saleUserId,
        centerName: nullable(input.centerName),
        companyId: nullable(input.companyId),
        insuranceNumber: nullable(input.insuranceNumber),
        insuranceNote: nullable(input.insuranceNote),
        nationalId: nullable(input.nationalId),
        idIssueDate: nullable(input.idIssueDate),
        idIssuePlace: nullable(input.idIssuePlace),
        permanentAddress: nullable(input.permanentAddress),
        bankName: nullable(input.bankName),
        bankAccountNumber: nullable(input.bankAccountNumber),
        note: nullable(input.note),
        createdBy,
      }
    );
    return { id: lower(row.id) as string };
  },

  async update(id, input, saleUserId) {
    await ensureSchemaReady();
    await execute(
      `UPDATE dbo.worker_profiles SET
         full_name = :fullName, date_of_birth = :dateOfBirth, phone = :phone, gender = :gender,          sale_user_id = CASE WHEN :setSale = 1 THEN :saleUserId ELSE sale_user_id END,
         center_name = :centerName, company_id = :companyId, insurance_number = :insuranceNumber, insurance_note = :insuranceNote,
         national_id = :nationalId, id_issue_date = :idIssueDate, id_issue_place = :idIssuePlace, permanent_address = :permanentAddress,
         bank_name = :bankName, bank_account_number = :bankAccountNumber, note = :note, updated_at = SYSUTCDATETIME()
       WHERE id = :id AND deleted_at IS NULL`,
      {
        id,
        fullName: input.fullName,
        dateOfBirth: input.dateOfBirth,
        phone: input.phone,
        gender: input.gender,
        setSale: saleUserId === undefined ? 0 : 1,
        saleUserId: saleUserId ?? null,
        centerName: nullable(input.centerName),
        companyId: nullable(input.companyId),
        insuranceNumber: nullable(input.insuranceNumber),
        insuranceNote: nullable(input.insuranceNote),
        nationalId: nullable(input.nationalId),
        idIssueDate: nullable(input.idIssueDate),
        idIssuePlace: nullable(input.idIssuePlace),
        permanentAddress: nullable(input.permanentAddress),
        bankName: nullable(input.bankName),
        bankAccountNumber: nullable(input.bankAccountNumber),
        note: nullable(input.note),
      }
    );
  },

  async isAssignableSale(userId) {
    await ensureSchemaReady();
    const rows = await select(
      "SELECT 1 AS ok FROM dbo.users WHERE id = :userId AND role = 'sale' AND status = 'approved' AND deleted_at IS NULL",
      { userId }
    );
    return rows.length > 0;
  },

  async softDelete(id) {
    await ensureSchemaReady();
    await execute("UPDATE dbo.worker_profiles SET deleted_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = :id AND deleted_at IS NULL", { id });
  },

  async getIdCardsStatus(workerId) {
    await ensureSchemaReady();
    const rows = await select(
      `SELECT side, mime_type, size_bytes, uploaded_at
       FROM dbo.worker_profile_files
       WHERE worker_profile_id = :workerId AND replaced_at IS NULL`,
      { workerId }
    );
    const status: WorkerIdCardsStatus = { front: null, back: null };
    for (const row of rows) {
      const side = String(row.side) as IdCardSide;
      if (side === "front" || side === "back") {
        status[side] = {
          hasImage: true,
          mimeType: String(row.mime_type) as IdCardMimeType,
          sizeBytes: Number(row.size_bytes),
          uploadedAt: row.uploaded_at,
        };
      }
    }
    return status;
  },

  async getIdCardFile(workerId, side) {
    await ensureSchemaReady();
    const [row] = await select(
      `SELECT storage_key, mime_type, size_bytes
       FROM dbo.worker_profile_files
       WHERE worker_profile_id = :workerId AND side = :side AND replaced_at IS NULL`,
      { workerId, side }
    );
    if (!row) return null;
    const storageKey = String(row.storage_key);
    const buffer = await readIdCardFile(storageKey);
    return {
      buffer,
      mimeType: String(row.mime_type) as IdCardMimeType,
      sizeBytes: Number(row.size_bytes),
    };
  },

  async saveIdCard(
    workerId,
    side,
    input,
    options?: {
      rootDir?: string;
      unlinkFn?: (targetPath: string) => Promise<void>;
    }
  ) {
    await ensureSchemaReady();
    const rootDir = options?.rootDir;
    const storageKey = generateStorageKey(input.mimeType);
    await writeIdCardFile(storageKey, input.buffer, rootDir);

    let previousStorageKey: string | null = null;
    let inserted: Record<string, unknown>;
    try {
      inserted = await sequelize.transaction(async (transaction) => {
        const existing = await select(
          `SELECT id, storage_key
           FROM dbo.worker_profile_files WITH (UPDLOCK, HOLDLOCK)
           WHERE worker_profile_id = :workerId AND side = :side AND replaced_at IS NULL`,
          { workerId, side },
          transaction
        );
        if (existing.length > 0) {
          previousStorageKey = String(existing[0].storage_key);
          await execute(
            `UPDATE dbo.worker_profile_files
             SET replaced_at = SYSUTCDATETIME()
             WHERE worker_profile_id = :workerId AND side = :side AND replaced_at IS NULL`,
            { workerId, side },
            transaction
          );
        }

        const [created] = await select(
          `INSERT INTO dbo.worker_profile_files
             (worker_profile_id, side, storage_key, mime_type, size_bytes, sha256, uploaded_by)
           OUTPUT INSERTED.uploaded_at
           VALUES (:workerId, :side, :storageKey, :mimeType, :sizeBytes, :sha256, :uploadedBy)`,
          {
            workerId,
            side,
            storageKey,
            mimeType: input.mimeType,
            sizeBytes: input.sizeBytes,
            sha256: input.sha256,
            uploadedBy: input.uploadedBy,
          },
          transaction
        );
        return created;
      });
    } catch (dbError) {
      // Only delete the newly written file when the DB transaction itself fails/rolls back
      await removeIdCardFileQuietly(storageKey, rootDir);
      throw dbError;
    }

    // DB transaction has committed. Never delete `storageKey` or fail the request after this point.
    if (previousStorageKey && previousStorageKey !== storageKey) {
      await tryDeleteReplacedIdCardFile(previousStorageKey, {
        rootDir,
        unlinkFn: options?.unlinkFn,
      });
    }

    return {
      hasImage: true,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      uploadedAt: inserted.uploaded_at,
    };
  },
};

export async function isStorageKeyActiveInDb(storageKey: string): Promise<boolean> {
  await ensureSchemaReady();
  const rows = await select(
    `SELECT 1 AS active
     FROM dbo.worker_profile_files
     WHERE storage_key = :storageKey AND replaced_at IS NULL`,
    { storageKey }
  );
  return rows.length > 0;
}

export const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;

let inFlightCleanupPromise: Promise<{ deleted: string[]; skippedActive: string[]; remaining: string[] }> | null = null;

export async function cleanupReplacedIdCardFiles(options?: {
  rootDir?: string;
  unlinkFn?: (targetPath: string) => Promise<void>;
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  retryDelayMs?: number;
}) {
  if (inFlightCleanupPromise) {
    return inFlightCleanupPromise;
  }
  const run = processIdCardCleanupQueue({
    isKeyActiveInDb: isStorageKeyActiveInDb,
    rootDir: options?.rootDir,
    unlinkFn: options?.unlinkFn,
    renameFn: options?.renameFn,
    retryDelayMs: options?.retryDelayMs,
  });
  inFlightCleanupPromise = run;
  try {
    return await run;
  } finally {
    if (inFlightCleanupPromise === run) {
      inFlightCleanupPromise = null;
    }
  }
}

export function startIdCardCleanupScheduler(options?: {
  intervalMs?: number;
  rootDir?: string;
  unlinkFn?: (targetPath: string) => Promise<void>;
  runCleanupFn?: () => Promise<unknown>;
}): { stop: () => void; initialRun: Promise<void>; isTickRunning: () => boolean } {
  const intervalMs = options?.intervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
  const executeCleanup =
    options?.runCleanupFn ??
    (() =>
      cleanupReplacedIdCardFiles({
        rootDir: options?.rootDir,
        unlinkFn: options?.unlinkFn,
      }));

  let tickRunning = false;

  const runSafeTick = async (): Promise<void> => {
    if (tickRunning) return;
    tickRunning = true;
    try {
      await executeCleanup();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      console.warn(`[id-card-cleanup] Lượt dọn file CCCD tự động gặp lỗi (${code ?? "ERROR"}). Sẽ thử lại ở chu kỳ tiếp theo.`);
    } finally {
      tickRunning = false;
    }
  };

  // Trigger initial startup cleanup asynchronously without blocking server startup
  const initialRun = runSafeTick();

  const timer = setInterval(() => {
    void runSafeTick();
  }, intervalMs);
  timer.unref();

  return {
    stop: () => clearInterval(timer),
    initialRun,
    isTickRunning: () => tickRunning,
  };
}
