/*
  Migration 003: add nvvp_user_id personal ownership on dbo.worker_profiles
  and enforce single personal assignee (either sale_user_id OR nvvp_user_id, never both).

  Target guard: allow-listed for WorkerManagement_Test ONLY.
  Do NOT run on the main database (WorkerManagement) until tested and explicitly approved.

  Run with a login that has ALTER on dbo.worker_profiles (for example Windows DBA login or db_ddladmin):
    sqlcmd -S localhost,1433 -d WorkerManagement_Test -E -I -b -i database\migrations\003_worker_nvvp_owner.sql

  -I (QUOTED_IDENTIFIER ON) is required for the filtered index below.
  The script is re-runnable: every object is created only when missing, and backfill only touches
  active rows where nvvp_user_id IS NULL AND sale_user_id IS NULL.

  Backfill rules:
    * Only active worker profiles (deleted_at IS NULL)
    * Only when sale_user_id IS NULL (never overwrite or conflict with an existing Sale assignment)
    * Only when created_by references an active approved NVVP account (role='nvvp', status='approved', deleted_at IS NULL)
    * Never alters created_by or sale_user_id

  Rollback (manual, after taking a backup):
    IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_worker_profiles_single_owner' AND parent_object_id = OBJECT_ID(N'dbo.worker_profiles'))
        ALTER TABLE dbo.worker_profiles DROP CONSTRAINT CK_worker_profiles_single_owner;
    IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_worker_profiles_nvvp' AND object_id = OBJECT_ID(N'dbo.worker_profiles'))
        DROP INDEX IX_worker_profiles_nvvp ON dbo.worker_profiles;
    IF EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_worker_profiles_nvvp')
        ALTER TABLE dbo.worker_profiles DROP CONSTRAINT FK_worker_profiles_nvvp;
    IF COL_LENGTH(N'dbo.worker_profiles', N'nvvp_user_id') IS NOT NULL
        ALTER TABLE dbo.worker_profiles DROP COLUMN nvvp_user_id;
*/
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET XACT_ABORT ON;
GO

IF DB_NAME() NOT IN (N'WorkerManagement_Test')
   OR OBJECT_ID(N'dbo.worker_profiles', N'U') IS NULL
   OR OBJECT_ID(N'dbo.users', N'U') IS NULL
BEGIN
    DECLARE @msg NVARCHAR(300) = N'Refusing to run migration 003: database ' + QUOTENAME(DB_NAME())
        + N' is not allow-listed, or dbo.worker_profiles / dbo.users are missing.';
    RAISERROR(@msg, 16, 1);
    SET NOEXEC ON;
END;
GO
PRINT N'Migration 003 target database: ' + DB_NAME();
GO

/* ---------- A. Pre-check (read-only aggregate counts, no PII) ---------- */
SELECT
    (SELECT COUNT(*) FROM dbo.users WHERE role = 'nvvp' AND status = 'approved' AND deleted_at IS NULL) AS active_nvvp_accounts,
    (SELECT COUNT(*) FROM dbo.worker_profiles w JOIN dbo.users u ON u.id = w.created_by
      WHERE w.deleted_at IS NULL AND w.sale_user_id IS NULL
        AND u.role = 'nvvp' AND u.status = 'approved' AND u.deleted_at IS NULL) AS eligible_for_backfill,
    (SELECT COUNT(*) FROM dbo.worker_profiles w JOIN dbo.users u ON u.id = w.created_by
      WHERE w.deleted_at IS NULL AND w.sale_user_id IS NOT NULL
        AND u.role = 'nvvp') AS skipped_conflict_has_sale,
    (SELECT COUNT(*) FROM dbo.worker_profiles w JOIN dbo.users s ON s.id = w.sale_user_id
      WHERE s.role <> 'sale') AS existing_non_sale_refs;
GO

/* ---------- B. Add column, FK, filtered index, and single-owner CHECK ---------- */
IF COL_LENGTH(N'dbo.worker_profiles', N'nvvp_user_id') IS NULL
    ALTER TABLE dbo.worker_profiles ADD nvvp_user_id UNIQUEIDENTIFIER NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_worker_profiles_nvvp')
    ALTER TABLE dbo.worker_profiles ADD CONSTRAINT FK_worker_profiles_nvvp
        FOREIGN KEY (nvvp_user_id) REFERENCES dbo.users (id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_worker_profiles_nvvp' AND object_id = OBJECT_ID(N'dbo.worker_profiles'))
    CREATE INDEX IX_worker_profiles_nvvp ON dbo.worker_profiles (nvvp_user_id) WHERE deleted_at IS NULL;
GO

IF EXISTS (SELECT 1 FROM dbo.worker_profiles WHERE sale_user_id IS NOT NULL AND nvvp_user_id IS NOT NULL)
BEGIN
    RAISERROR(N'Cannot add CK_worker_profiles_single_owner: rows exist with both sale_user_id and nvvp_user_id set.', 16, 1);
    SET NOEXEC ON;
END;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_worker_profiles_single_owner' AND parent_object_id = OBJECT_ID(N'dbo.worker_profiles'))
    ALTER TABLE dbo.worker_profiles ADD CONSTRAINT CK_worker_profiles_single_owner
        CHECK (NOT (sale_user_id IS NOT NULL AND nvvp_user_id IS NOT NULL));
GO

/* ---------- C. Safe backfill for active profiles created by active NVVP without Sale ---------- */
UPDATE w
SET w.nvvp_user_id = w.created_by
FROM dbo.worker_profiles w
INNER JOIN dbo.users u ON u.id = w.created_by
WHERE w.deleted_at IS NULL
  AND w.nvvp_user_id IS NULL
  AND w.sale_user_id IS NULL
  AND u.role = 'nvvp'
  AND u.status = 'approved'
  AND u.deleted_at IS NULL;

PRINT N'Migration 003 backfilled rows: ' + CAST(@@ROWCOUNT AS NVARCHAR(20));
GO

PRINT N'Migration 003 finished.';
GO
SET NOEXEC OFF;
GO

