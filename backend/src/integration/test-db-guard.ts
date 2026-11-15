/**
 * Safety gate for integration tests. Import this file FIRST in every integration test.
 *
 * - Forces the connection to WorkerManagement_Test before config/database.ts is evaluated
 *   (dotenv never overrides variables that are already set).
 * - Requires an explicit opt-in: CONFIRM_TEST_DB=WorkerManagement_Test.
 * - assertTestDatabase() must succeed (SELECT DB_NAME()) before any write is issued.
 */
export const TEST_DATABASE = "WorkerManagement_Test";

if (process.env.CONFIRM_TEST_DB !== TEST_DATABASE) {
  throw new Error(
    `Integration tests write data. Set CONFIRM_TEST_DB=${TEST_DATABASE} to confirm the target; refusing to run.`
  );
}

process.env.DB_NAME = TEST_DATABASE;
process.env.DB_DIALECT = "mssql";

type Selector = (sql: string) => Promise<Array<Record<string, unknown>>>;

export async function assertTestDatabase(select: Selector): Promise<void> {
  const [row] = await select("SELECT DB_NAME() AS db");
  if (row?.db !== TEST_DATABASE) {
    throw new Error(`Connected database is not ${TEST_DATABASE}; refusing to write.`);
  }
}
