import { assertTestDatabase, TEST_DATABASE } from "../dev-test-guard.js";
import { QueryTypes } from "sequelize";

import { sequelize } from "../models/index.js";

// Seeds the Admin from ADMIN_* settings into WorkerManagement_Test only.
// The target is verified twice before seed-admin.ts is even loaded, so nothing can be written elsewhere.
try {
  if (sequelize.config.database !== TEST_DATABASE) {
    throw new Error(`Sequelize is not configured for ${TEST_DATABASE}; refusing to seed.`);
  }
  await sequelize.authenticate();
  await assertTestDatabase((sql) => sequelize.query(sql, { type: QueryTypes.SELECT }));
  console.info(`[TEST DB] Target verified: ${TEST_DATABASE}`);
} catch (error) {
  console.error("Seed refused:", error instanceof Error ? error.message : error);
  await sequelize.close().catch(() => undefined);
  process.exit(1);
}

await import("./seed-admin.js");
