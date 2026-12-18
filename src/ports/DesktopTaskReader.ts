import type { ReaderCommandResult } from "../domain/desktop/appTaskReaders.js";

export type DesktopTaskReaderRunner = (
  argv: readonly string[],
  timeoutS: number,
  signal?: AbortSignal,
) => Promise<ReaderCommandResult>;
