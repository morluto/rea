import { RegularFileCapacityError } from "../../filesystem/readStableFileBytes.js";
import { desktopFileReadBudget } from "../../desktop/AgentEnvComputer.js";
import {
  hostFileCapacityConstraint,
  cancelledBy,
  carriedReason,
} from "../../domain/analysisErrorCore.js";
import type { HostFileReader } from "../../ports/HostFileReader.js";

export const bundleTaskReader = (
  readHostFile: HostFileReader,
  signal: AbortSignal,
  operation: "measure_build_task" | "check_build_task",
) => {
  const budget = desktopFileReadBudget();
  return async (path: string) => {
    try {
      return await readHostFile(
        path,
        budget.effectiveBytes,
        signal,
        true,
        (reason) => cancelledBy(operation, carriedReason(reason)),
      );
    } catch (cause: unknown) {
      if (!(cause instanceof RegularFileCapacityError)) throw cause;
      throw hostFileCapacityConstraint(
        operation,
        "Task file exceeds the host read budget",
        budget,
        cause,
      );
    }
  };
};
