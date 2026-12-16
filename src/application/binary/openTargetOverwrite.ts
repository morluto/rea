import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { TextFileOverwrite } from "../../resources/index.js";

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
