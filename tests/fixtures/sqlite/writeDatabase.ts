import { DatabaseSync } from "node:sqlite";

export const writeDatabaseFixture = (path: string, sql: string): void => {
  const database = new DatabaseSync(path);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
};
