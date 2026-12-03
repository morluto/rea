import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { TextFileOverwrite } from "../../resources/index.js";

/**
 * Replacement policy for a session output file. A caller's `overwrite: true`
 * never replaces the open target or the path the caller selected to open it.
 */
export const overwriteExceptOpenTarget = (
  overwrite: boolean,
  target: BinaryTarget | undefined,
): TextFileOverwrite =>
  overwrite && target !== undefined
    ? {
        except:
          target.callerInputPath === undefined
            ? [target.path]
            : [target.path, target.callerInputPath],
        role: "the open analysis target",
      }
    : overwrite;
