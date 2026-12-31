import type { JsonObject } from "../../src/domain/analysisView/environmentStateRules.js";

const archiveDigits = (clock: string): string =>
  clock.replace(/\D/gu, "").slice(0, 14);

export const bookmark = (
  id: number,
  url: string,
  title: string,
  added: string,
): JsonObject => ({
  id,
  url,
  title,
  web_archive_snapshot_url: `https://web.archive.org/web/${archiveDigits(added)}/${url}`,
  date_added: added,
  date_modified: added,
});
