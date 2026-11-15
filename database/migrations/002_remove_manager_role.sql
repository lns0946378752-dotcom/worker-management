/*
  Migration 002 (PLAN, NOT EXECUTED): stop the database from accepting the removed 'manager' role.

  The application already rejects 'manager' everywhere (API validation, login and every request
  re-read the role from the database). This script only hardens the schema so that the
  database cannot store the role either.

  What it does NOT do:
    * It never changes a user's role, status or password. Accounts still holding 'manager'
      must be handled by an Admin first (assign sale / nvvp / admin explicitly, or disable them).
    * It never drops dbo.manager_company_assignments or any data. The table is kept as an
      inert historical record; nothing in the application reads or writes it any more.

  Order of operations:
    1. Run the pre-check (section A) on the target database. It is read-only.
    2. Resolve every listed account through the Admin UI ("Phân quyền").
    3. Run sections B and C. They refuse to run while any 'manager' row exists.

  Run with a login that has ALTER on dbo.users. Allow-listed database: TEST only. A human must add
  the real database name below after taking a backup.

    sqlcmd -S <server> -d WorkerManagement_Test -I -b -i database\migrations\002_remove_manager_role.sql

  Rollback (restores the 001 behaviour, only needed if 'manager' must be allowed again):
    ALTER TABLE dbo.users DROP CONSTRAINT CK_users_role_v3;
    ALTER TABLE dbo.users ADD CONSTRAINT CK_users_role_v2
        CHECK (role IN ('admin', 'manager', 'sale', 'nvvp', 'user'));
*/
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET XACT_ABORT ON;
GO

IF DB_NAME() NOT IN (N'WorkerManagement_Test')
   OR OBJECT_ID(N'dbo.users', N'U') IS NULL
BEGIN
    DECLARE @msg NVARCHAR(300) = N'Refusing to run migration 002: database ' + QUOTENAME(DB_NAME()) + N' is not allow-listed.';
    RAISERROR(@msg, 16, 1);
    SET NOEXEC ON;
END;
GO
PRINT N'Migration 002 target database: ' + DB_NAME();
GO

/* ---------- A. pre-check (read-only): accounts that still hold the removed role ---------- */
SELECT id, status, deleted_at,
       (SELECT COUNT(*) FROM dbo.manager_company_assignments a WHERE a.manager_user_id = u.id AND a.revoked_at IS NULL) AS active_assignments
FROM dbo.users u
WHERE role = 'manager';
GO

/* ---------- B. refuse to continue while any manager row exists ---------- */
IF EXISTS (SELECT 1 FROM dbo.users WHERE role = 'manager')
BEGIN
    RAISERROR(N'Accounts with role manager still exist. Reassign or disable them in the Admin UI first.', 16, 1);
    SET NOEXEC ON;
END;
GO

/* ---------- C. tighten the role check (new constraint first, then drop the old one) ---------- */
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_users_role_v3' AND parent_object_id = OBJECT_ID(N'dbo.users'))
    ALTER TABLE dbo.users ADD CONSTRAINT CK_users_role_v3
        CHECK (role IN ('admin', 'sale', 'nvvp', 'user'));
GO

IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_users_role_v2' AND parent_object_id = OBJECT_ID(N'dbo.users'))
    ALTER TABLE dbo.users DROP CONSTRAINT CK_users_role_v2;
GO

SET NOEXEC OFF;
GO
