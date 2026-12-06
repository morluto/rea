import type {
  BinaryTarget,
  RawBinaryLoad,
} from "../../domain/binaryTargetTypes.js";

import { liveBinaryTargetSummarySchema } from "../../domain/liveBinaryTargetSummary.js";
import { providerLanguageIdentity } from "../../domain/providerLanguage.js";
import {
  isLegacyRawLoad,
  rawLoadAddressFields,
} from "../../domain/rawBinary.js";

/** A legacy-equivalent load reports only its entry, exactly as before. */
const rawLoadSummary = (load: RawBinaryLoad) => ({
  entry_point: load.entryPoint,
  ...(isLegacyRawLoad(load)
    ? {}
    : {
        ...rawLoadAddressFields(load),
        // REA checks a provider language against its catalog, not its decoding.
        ...(load.providerLanguage === undefined
          ? {}
          : {
              provider_language: {
                ...providerLanguageIdentity(load.providerLanguage),
                verification: "unverified",
              },
            }),
      }),
});

/** Preserve the admitted target interpretation in public lifecycle results. */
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
    ...(target.format === "esp-flash-image"
      ? {
          flash_offset: target.espFlash.flashOffset,
          partition_table_offset: target.espFlash.partitionTableOffset,
        }
      : {}),
  });
