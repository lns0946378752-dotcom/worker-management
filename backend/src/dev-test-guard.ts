/**
 * Import this file FIRST in the test-database dev server. It only changes this process's
 * environment (never .env) and must run before config/database.ts is evaluated,
 * because dotenv does not override variables that are already set.
 */
export const TEST_DATABASE = "WorkerManagement_Test";
export const TEST_API_PORT = "4001";
export const TEST_WEB_ORIGIN = "http://localhost:5174";

process.env.DB_NAME = TEST_DATABASE;
process.env.DB_DIALECT = "mssql";
process.env.PORT = TEST_API_PORT;
process.env.CLIENT_ORIGIN = TEST_WEB_ORIGIN;

type Selector = (sql: string) => Promise<Array<Record<string, unknown>>>;

export async function assertTestDatabase(select: Selector): Promise<void> {
  const [row] = await select("SELECT DB_NAME() AS db");
  if (row?.db !== TEST_DATABASE) {
    throw new Error(`Connected database is not ${TEST_DATABASE}; refusing to start.`);
  }
}
