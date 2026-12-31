import { createHash } from "node:crypto";
import { err, ok, type Result } from "../result.js";
import { createHexRecordDecoder, type HexRecordImage } from "./hexRecords.js";
import {
  planIntelHexProgram,
  type IntelHexProgram,
  type IntelHexProgramRefusal,
  type IntelHexSelection,
} from "./intelHexProgram.js";
import type { RegionDecodeFailure } from "./regionDecoder.js";

export type IntelHexReadFailure =
  | { readonly kind: "decode"; readonly cause: RegionDecodeFailure }
  | { readonly kind: "program"; readonly cause: IntelHexProgramRefusal };

interface DecodedProgram {
  readonly program: IntelHexProgram;
  readonly packedSha256: string;
  readonly regions: HexRecordImage["regions"];
}

export const createIntelHexProgramReader = (
  size: number,
  selection: IntelHexSelection,
) => {
  let decoder = createHexRecordDecoder("intel-hex", size);
  return {
    write(chunk: Uint8Array): void {
      if (!decoder.ok) return;
      const result = decoder.value.write(chunk);
      if (!result.ok) decoder = result;
    },
    finish(): Result<DecodedProgram, IntelHexReadFailure> {
      const image = decoder.ok ? decoder.value.finish() : decoder;
      if (!image.ok) return err({ kind: "decode", cause: image.error });
      const planned = planIntelHexProgram(image.value, selection);
      if (!planned.ok) return err({ kind: "program", cause: planned.error });
      const packed = createHash("sha256");
      for (const { bytes } of image.value.regions) packed.update(bytes);
      return ok({
        program: planned.value,
        packedSha256: packed.digest("hex"),
        regions: image.value.regions,
      });
    },
  };
};
