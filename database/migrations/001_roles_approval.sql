/*
  Migration 001: account approval, four business roles, manager assignments,
  NVVP view grants, worker profiles and audit log.

  NOT EXECUTED YET. Review, back up WorkerManagement, then run on a copy first.

  Run with a login that has ALTER on dbo.users and CREATE TABLE in dbo
  (for example db_ddladmin plus REFERENCES on dbo.users/dbo.companies, or a DBA login).
  The application login (worker_management_app) is not assumed to have these rights.

    sqlcmd -S localhost,1433 -d WorkerManagement -I -b -i database\migrations\001_roles_approval.sql

  -I (QUOTED_IDENTIFIER ON) is required for the filtered unique indexes below.
  The script is re-runnable: every object is created only when missing.

  Data effects (the only writes to existing rows):
    * every existing user gets status 'pending' (column default) ...
    * ... except accounts with role 'admin', which are set to 'approved'.
  No role is changed. Legacy role 'user' is kept as a transitional value that carries
  NO permissions; an Admin must assign admin/manager/sale/nvvp explicitly.

  Deleting an account is a soft delete (users.deleted_at + status 'disabled').
  No foreign key uses ON DELETE CASCADE; hard-deleting a referenced user is blocked.
*/
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET XACT_ABORT ON;
GO

/*
  Target guard (works in SSMS and sqlcmd): the script only executes in a database listed below.
  In any other database an error is raised and SET NOEXEC ON makes every following batch compile-only.
  Currently allow-listed: the TEST database only. To run on the real database later, a human must
  deliberately add its name here after taking a backup; nothing else in this file names a database.
*/
IF DB_NAME() NOT IN (N'WorkerManagement')
   OR OBJECT_ID(N'dbo.users', N'U') IS NULL
   OR OBJECT_ID(N'dbo.companies', N'U') IS NULL
BEGIN
    DECLARE @msg NVARCHAR(300) = N'Refusing to run migration 001: database ' + QUOTENAME(DB_NAME())
        + N' is not allow-listed, or dbo.users / dbo.companies are missing.';
    RAISERROR(@msg, 16, 1);
    SET NOEXEC ON;
END;
GO
PRINT N'Migration 001 target database: ' + DB_NAME();
GO

/* ---------- 1. users: status columns ---------- */
IF COL_LENGTH(N'dbo.users', N'status') IS NULL
    ALTER TABLE dbo.users ADD
        status VARCHAR(10) NOT NULL CONSTRAINT DF_users_status DEFAULT 'pending',
        status_changed_at DATETIME2(3) NULL,
        approved_by UNIQUEIDENTIFIER NULL,
        deleted_at DATETIME2(3) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_users_status' AND parent_object_id = OBJECT_ID(N'dbo.users'))
    ALTER TABLE dbo.users ADD CONSTRAINT CK_users_status
        CHECK (status IN ('pending', 'approved', 'rejected', 'disabled'));
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_users_deleted_disabled' AND parent_object_id = OBJECT_ID(N'dbo.users'))
    ALTER TABLE dbo.users ADD CONSTRAINT CK_users_deleted_disabled
        CHECK (deleted_at IS NULL OR status = 'disabled');
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_users_approved_by')
    ALTER TABLE dbo.users ADD CONSTRAINT FK_users_approved_by
        FOREIGN KEY (approved_by) REFERENCES dbo.users (id);
GO

/* ---------- 2. users: role check (admin, manager, sale, nvvp + legacy 'user') ---------- */
/* Add the new check first, then drop only the original CK_users_role, so there is never a window without a role check. */
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_users_role_v2' AND parent_object_id = OBJECT_ID(N'dbo.users'))
    ALTER TABLE dbo.users ADD CONSTRAINT CK_users_role_v2
        CHECK (role IN ('admin', 'manager', 'sale', 'nvvp', 'user'));
GO

IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_users_role' AND parent_object_id = OBJECT_ID(N'dbo.users'))
    ALTER TABLE dbo.users DROP CONSTRAINT CK_users_role;
GO

/* Fail loudly if some other constraint on [role] (unknown name) would still block the new roles. */
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE parent_object_id = OBJECT_ID(N'dbo.users')
      AND name NOT IN (N'CK_users_role_v2', N'CK_users_status', N'CK_users_deleted_disabled')
      AND definition LIKE N'%[[]role]%'
)
    THROW 50001, N'Another CHECK constraint on dbo.users.role exists. Inspect sys.check_constraints and drop it manually.', 1;
GO

/* ---------- 3. users: existing data ---------- */
UPDATE dbo.users
SET status = 'approved', status_changed_at = SYSUTCDATETIME()
WHERE role = 'admin' AND status = 'pending';
GO

/* ---------- 4. manager <-> company assignments (revocable) ---------- */
IF OBJECT_ID(N'dbo.manager_company_assignments', N'U') IS NULL
BEGIN
    BEGIN TRANSACTION;
    CREATE TABLE dbo.manager_company_assignments (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_manager_company_assignments PRIMARY KEY DEFAULT NEWSEQUENTIALID(),
        manager_user_id UNIQUEIDENTIFIER NOT NULL,
        company_id UNIQUEIDENTIFIER NOT NULL,
        assigned_by UNIQUEIDENTIFIER NOT NULL,
        assigned_at DATETIME2(3) NOT NULL CONSTRAINT DF_mca_assigned_at DEFAULT SYSUTCDATETIME(),
        revoked_at DATETIME2(3) NULL,
        revoked_by UNIQUEIDENTIFIER NULL,
        CONSTRAINT FK_mca_manager FOREIGN KEY (manager_user_id) REFERENCES dbo.users (id),
        CONSTRAINT FK_mca_company FOREIGN KEY (company_id) REFERENCES dbo.companies (id),
        CONSTRAINT FK_mca_assigned_by FOREIGN KEY (assigned_by) REFERENCES dbo.users (id),
        CONSTRAINT FK_mca_revoked_by FOREIGN KEY (revoked_by) REFERENCES dbo.users (id),
        CONSTRAINT CK_mca_revoked CHECK (
            (revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
        )
    );
    CREATE UNIQUE INDEX UX_mca_active ON dbo.manager_company_assignments (manager_user_id, company_id)
        WHERE revoked_at IS NULL;
    CREATE INDEX IX_mca_company ON dbo.manager_company_assignments (company_id);
    COMMIT TRANSACTION;
END;
GO

/* ---------- 5. NVVP permission to view the worker list (none by default) ---------- */
IF OBJECT_ID(N'dbo.worker_list_grants', N'U') IS NULL
BEGIN
    BEGIN TRANSACTION;
    CREATE TABLE dbo.worker_list_grants (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_worker_list_grants PRIMARY KEY DEFAULT NEWSEQUENTIALID(),
        user_id UNIQUEIDENTIFIER NOT NULL,
        granted_by UNIQUEIDENTIFIER NOT NULL,
        granted_at DATETIME2(3) NOT NULL CONSTRAINT DF_wlg_granted_at DEFAULT SYSUTCDATETIME(),
        revoked_at DATETIME2(3) NULL,
        revoked_by UNIQUEIDENTIFIER NULL,
        CONSTRAINT FK_wlg_user FOREIGN KEY (user_id) REFERENCES dbo.users (id),
        CONSTRAINT FK_wlg_granted_by FOREIGN KEY (granted_by) REFERENCES dbo.users (id),
        CONSTRAINT FK_wlg_revoked_by FOREIGN KEY (revoked_by) REFERENCES dbo.users (id),
        CONSTRAINT CK_wlg_revoked CHECK (
            (revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
        )
    );
    CREATE UNIQUE INDEX UX_wlg_active ON dbo.worker_list_grants (user_id) WHERE revoked_at IS NULL;
    COMMIT TRANSACTION;
END;
GO

/* ---------- 6. worker profiles (separate from login accounts) ---------- */
IF OBJECT_ID(N'dbo.worker_profiles', N'U') IS NULL
BEGIN
    BEGIN TRANSACTION;
    CREATE TABLE dbo.worker_profiles (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_worker_profiles PRIMARY KEY DEFAULT NEWSEQUENTIALID(),
        full_name NVARCHAR(120) NOT NULL,
        date_of_birth DATE NOT NULL,
        phone VARCHAR(30) NOT NULL,
        gender VARCHAR(10) NOT NULL,
        sale_user_id UNIQUEIDENTIFIER NULL,
        center_name NVARCHAR(160) NULL,
        company_id UNIQUEIDENTIFIER NULL,
        insurance_number VARCHAR(30) NULL,
        insurance_note NVARCHAR(500) NULL,
        national_id VARCHAR(20) NULL,
        id_issue_date DATE NULL,
        id_issue_place NVARCHAR(160) NULL,
        permanent_address NVARCHAR(300) NULL,
        bank_name NVARCHAR(120) NULL,
        bank_account_number VARCHAR(30) NULL,
        note NVARCHAR(1000) NULL,
        created_by UNIQUEIDENTIFIER NOT NULL,
        created_at DATETIME2(3) NOT NULL CONSTRAINT DF_worker_profiles_created_at DEFAULT SYSUTCDATETIME(),
        updated_at DATETIME2(3) NOT NULL CONSTRAINT DF_worker_profiles_updated_at DEFAULT SYSUTCDATETIME(),
        deleted_at DATETIME2(3) NULL,
        CONSTRAINT FK_worker_profiles_sale FOREIGN KEY (sale_user_id) REFERENCES dbo.users (id),
        CONSTRAINT FK_worker_profiles_company FOREIGN KEY (company_id) REFERENCES dbo.companies (id),
        CONSTRAINT FK_worker_profiles_created_by FOREIGN KEY (created_by) REFERENCES dbo.users (id),
        CONSTRAINT CK_worker_profiles_gender CHECK (gender IN ('male', 'female', 'other')),
        CONSTRAINT CK_worker_profiles_dob CHECK (date_of_birth >= '1900-01-01'),
        CONSTRAINT CK_worker_profiles_national_id CHECK (national_id IS NULL OR national_id NOT LIKE '%[^0-9]%')
    );
    CREATE UNIQUE INDEX UX_worker_profiles_national_id ON dbo.worker_profiles (national_id)
        WHERE national_id IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IX_worker_profiles_company ON dbo.worker_profiles (company_id) WHERE deleted_at IS NULL;
    CREATE INDEX IX_worker_profiles_sale ON dbo.worker_profiles (sale_user_id) WHERE deleted_at IS NULL;
    CREATE INDEX IX_worker_profiles_phone ON dbo.worker_profiles (phone);
    COMMIT TRANSACTION;
END;
GO

/*
  ID-card images: the file lives on the API server disk (backend/storage/worker-ids/, git-ignored),
  outside any public web root. The database stores only the generated storage key and metadata;
  images are served through an authenticated endpoint, never as a public URL.
*/
IF OBJECT_ID(N'dbo.worker_profile_files', N'U') IS NULL
BEGIN
    BEGIN TRANSACTION;
    CREATE TABLE dbo.worker_profile_files (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_worker_profile_files PRIMARY KEY DEFAULT NEWSEQUENTIALID(),
        worker_profile_id UNIQUEIDENTIFIER NOT NULL,
        side VARCHAR(5) NOT NULL,
        storage_key VARCHAR(80) NOT NULL,
        mime_type VARCHAR(30) NOT NULL,
        size_bytes INT NOT NULL,
        sha256 CHAR(64) NOT NULL,
        uploaded_by UNIQUEIDENTIFIER NOT NULL,
        uploaded_at DATETIME2(3) NOT NULL CONSTRAINT DF_wpf_uploaded_at DEFAULT SYSUTCDATETIME(),
        replaced_at DATETIME2(3) NULL,
        CONSTRAINT FK_wpf_profile FOREIGN KEY (worker_profile_id) REFERENCES dbo.worker_profiles (id),
        CONSTRAINT FK_wpf_uploaded_by FOREIGN KEY (uploaded_by) REFERENCES dbo.users (id),
        CONSTRAINT UQ_wpf_storage_key UNIQUE (storage_key),
        CONSTRAINT CK_wpf_side CHECK (side IN ('front', 'back')),
        CONSTRAINT CK_wpf_mime CHECK (mime_type IN ('image/jpeg', 'image/png')),
        CONSTRAINT CK_wpf_size CHECK (size_bytes > 0 AND size_bytes <= 5242880)
    );
    CREATE UNIQUE INDEX UX_wpf_current ON dbo.worker_profile_files (worker_profile_id, side)
        WHERE replaced_at IS NULL;
    COMMIT TRANSACTION;
END;
GO

/*
  ---------- 7. audit log (history is never cascaded away) ----------
  details must never contain passwords, hashes, tokens, national IDs or bank numbers.
  Emails are stored as a snapshot so history stays readable after a soft delete.
*/
IF OBJECT_ID(N'dbo.audit_logs', N'U') IS NULL
BEGIN
    BEGIN TRANSACTION;
    CREATE TABLE dbo.audit_logs (
        id BIGINT IDENTITY(1, 1) NOT NULL CONSTRAINT PK_audit_logs PRIMARY KEY,
        actor_user_id UNIQUEIDENTIFIER NULL,
        actor_email VARCHAR(254) NULL,
        action VARCHAR(40) NOT NULL,
        target_user_id UNIQUEIDENTIFIER NULL,
        target_email VARCHAR(254) NULL,
        company_id UNIQUEIDENTIFIER NULL,
        details NVARCHAR(2000) NULL,
        created_at DATETIME2(3) NOT NULL CONSTRAINT DF_audit_logs_created_at DEFAULT SYSUTCDATETIME(),
        CONSTRAINT FK_audit_actor FOREIGN KEY (actor_user_id) REFERENCES dbo.users (id),
        CONSTRAINT FK_audit_target FOREIGN KEY (target_user_id) REFERENCES dbo.users (id),
        CONSTRAINT FK_audit_company FOREIGN KEY (company_id) REFERENCES dbo.companies (id),
        CONSTRAINT CK_audit_action CHECK (action IN (
            'account_approved', 'account_rejected', 'account_disabled', 'account_deleted',
            'role_changed', 'company_assigned', 'company_revoked',
            'worker_list_granted', 'worker_list_revoked'
        )),
        CONSTRAINT CK_audit_details_json CHECK (details IS NULL OR ISJSON(details) = 1)
    );
    CREATE INDEX IX_audit_logs_created ON dbo.audit_logs (created_at DESC);
    CREATE INDEX IX_audit_logs_target ON dbo.audit_logs (target_user_id, created_at DESC);
    COMMIT TRANSACTION;
END;
GO

PRINT N'Migration 001 finished.';
GO
SET NOEXEC OFF;
GO
