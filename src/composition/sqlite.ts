import { SqliteDatabaseService } from "../application/sqlite/SqliteDatabaseService.js";
import { SqliteDatabaseProvider } from "../sqlite/SqliteDatabaseProvider.js";

export const createSqliteDatabaseService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
): SqliteDatabaseService =>
  new SqliteDatabaseService(new SqliteDatabaseProvider(environment));
