import { assertTestDatabase, TEST_API_PORT, TEST_DATABASE, TEST_WEB_ORIGIN } from "./dev-test-guard.js";
import { QueryTypes } from "sequelize";

import { sequelize } from "./models/index.js";
import app from "./app.js";
import { startIdCardCleanupScheduler } from "./services/worker-service.js";
import { assertJwtConfiguration } from "./utils/access-token.js";

try {
  if (sequelize.config.database !== TEST_DATABASE) {
    throw new Error(`Sequelize is not configured for ${TEST_DATABASE}; refusing to start.`);
  }
  assertJwtConfiguration();
  await sequelize.authenticate();
  await assertTestDatabase((sql) => sequelize.query(sql, { type: QueryTypes.SELECT }));
  startIdCardCleanupScheduler();

  app.listen(Number(TEST_API_PORT), () => {
    console.info(`[TEST DB] API http://localhost:${TEST_API_PORT} -> ${TEST_DATABASE} (verified by DB_NAME())`);
    console.info(`[TEST DB] Allowed web origin: ${TEST_WEB_ORIGIN}`);
  });
} catch (error) {
  console.error("Test API refused to start:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
