import type {
  BinaryTarget,
  RawBinaryLoad,
} from "../../domain/binaryTargetTypes.js";

import { liveBinaryTargetSummarySchema } from "../../domain/liveBinaryTargetSummary.js";
import {
  isLegacyRawLoad,
  rawLoadAddressFields,
} from "../../domain/rawBinary.js";

const rawLoadSummary = (load: RawBinaryLoad) => ({
  entry_point: load.entryPoint,
  ...(isLegacyRawLoad(load) ? {} : rawLoadAddressFields(load)),
});

export const binaryTargetSummary = (target: BinaryTarget) =>
  liveBinaryTargetSummarySchema.parse({
    path: target.path,
    ...(target.callerInputPath === undefined
      ? {}
      : { caller_input_path: target.callerInputPath }),
    format: target.format,
    kind: target.kind,
    sha256: target.sha256,
    architecture: target.architecture ?? null,
    ...(target.format === "raw-binary"
      ? rawLoadSummary(target.rawLoad)
      : target.format === "gamecube-dol"
        ? { entry_point: target.entryPoint }
        : {}),
    ...(target.format === "intel-hex-program"
      ? {
          architecture_variant: target.intelHex.selection.variant,
          vector_table_address: `0x${target.intelHex.selection.vectorAddress.toString(16)}`,
          entry_point: `0x${target.intelHex.resetAddress.toString(16)}`,
        }
      : {}),
    ...(target.format !== "mach-o" && target.format !== "mach-o-universal"
      ? {}
      : target.debugCompanion === undefined
        ? {}
        : {
            debug_companion: {
              source_path: target.debugCompanion.sourcePath,
              uuid: target.debugCompanion.uuid,
              member_sha256: target.debugCompanion.memberSha256,
            },
          }),
    ...(target.format === "esp-flash-image"
      ? {
          flash_offset: target.espFlash.flashOffset,
          partition_table_offset: target.espFlash.partitionTableOffset,
        }
      : {}),
  });
