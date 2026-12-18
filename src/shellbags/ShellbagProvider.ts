import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import {
  createAnalysisExecution,
  type AnalysisExecution,
  type ExecutionOptions,
} from "../application/AnalysisProvider.js";
import type { ShellbagPort } from "../application/shellbags/ShellbagPort.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
  AnalysisCancelledError,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  SHELLBAGS_LIMITS,
  SHELLBAGS_PROVIDER_IDENTITY,
  type InspectShellbagsInput,
} from "../domain/shellbags/shellbags.js";
import { parseShellbagsHive } from "./ShellbagHiveParser.js";

export class ShellbagProvider implements ShellbagPort {
  async inspect(
    input: InspectShellbagsInput,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (options?.signal?.aborted)
      return err(
        new AnalysisCancelledError("inspect_shellbags", {
          cause: options.signal.reason,
        }),
      );

    let metadata;
    try {
      metadata = await stat(input.path);
    } catch (cause) {
      return err(
        new AnalysisInputError(
          "inspect_shellbags",
          { userMessage: "The supplied ShellBag hive path could not be inspected.", cause },
        ),
      );
    }
    if (!metadata.isFile())
      return err(
        new AnalysisInputError(
          "inspect_shellbags",
          { userMessage: "ShellBag hive input must be an explicit regular file, not a directory or device path." },
        ),
      );
    if (metadata.size > SHELLBAGS_LIMITS.maxHiveBytes)
      return err(
        new AnalysisResourceConstraintError(
          "inspect_shellbags",
          "file-size",
          `Hive exceeds the ${String(SHELLBAGS_LIMITS.maxHiveBytes)} byte ShellBag limit.`,
          { size: metadata.size, limit: SHELLBAGS_LIMITS.maxHiveBytes },
        ),
      );

    let handle;
    try {
      handle = await open(input.path, "r");
      const buffer = Buffer.allocUnsafe(Number(metadata.size));
      const read = await handle.read(buffer, 0, buffer.length, 0);
      if (read.bytesRead !== buffer.length)
        return err(
          new AnalysisInputError(
            "inspect_shellbags",
            { userMessage: "The ShellBag hive file could not be read completely." },
          ),
        );
      const bytes = new Uint8Array(buffer);
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      const inferKind = (path: string):
        | "ntuser"
        | "usrclass"
        | "unknown" => {
        const fileName = path.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
        if (fileName === "ntuser.dat") return "ntuser";
        if (fileName === "usrclass.dat") return "usrclass";
        return "unknown";
      };
      const hiveKind =
        input.hiveKind ??
        inferKind(input.path);
      const result = parseShellbagsHive(
        bytes,
        input.path,
        hiveKind,
        input.user,
        "caller-supplied",
      );
      result.artifact.sha256 = sha256;
      return ok(
        createAnalysisExecution(result, SHELLBAGS_PROVIDER_IDENTITY, {
          subject: {
            path: input.path,
            sha256,
            format: "file",
          },
          locations: [{ kind: "artifact-path", path: input.path }],
          limitations: [
            "Offline read-only registry hive inspection only.",
            "No live registry access or deleted-record carving.",
          ],
        }),
      );
    } catch (cause) {
      return err(
        new AnalysisInputError(
          "inspect_shellbags",
          { userMessage: "The offline ShellBag hive could not be read.", cause },
        ),
      );
    } finally {
      await handle?.close();
    }
  }

  async close(): Promise<void> {}
}
