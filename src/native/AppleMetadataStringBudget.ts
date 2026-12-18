import { isBinaryStringReadLimit } from "../domain/binaryContainer.js";
import { jsonStringByteLength } from "../domain/jsonStringByteLength.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { NATIVE_COMMAND_OUTPUT_BUDGET_BYTES } from "../domain/native/nativeCommandOutput.js";

const maximumBytes = NATIVE_COMMAND_OUTPUT_BUDGET_BYTES / 4;
const boundary = "apple-metadata-string-bytes";
const exhausted = `Apple metadata reached the ${maximumBytes}-byte aggregate string scan and decode budget`;

export interface AppleMetadataCStringReader {
  readCString(
    address: bigint,
    maximumBytes?: number,
    onScanned?: (bytes: number) => void,
  ): Buffer;
}

export function createAppleMetadataStringBudget(
  layout: AppleMetadataCStringReader,
) {
  let used = 0;
  let examined = 0;
  let decoded = 0;
  let limited = false;
  const refuse = (address: bigint, cause?: unknown): never => {
    limited = true;
    throw decodeLimit(
      "macho",
      `${exhausted} at 0x${address.toString(16)}`,
      { name: boundary, maximum: maximumBytes },
      { cause },
    );
  };
  return {
    read(address: bigint): string {
      const remaining = maximumBytes - used;
      if (limited || remaining < 2) return refuse(address);
      examined++;
      let bytes: Buffer;
      let scanned = 0;
      try {
        bytes = layout.readCString(address, remaining - 2, (amount) => {
          scanned += amount;
        });
      } catch (cause: unknown) {
        used += scanned;
        if (isBinaryStringReadLimit(cause)) return refuse(address, cause);
        throw cause;
      }
      let value: string;
      try {
        value = decodeStrictUtf8(bytes, "preserve");
      } catch (cause: unknown) {
        used += bytes.length + 2;
        throw cause;
      }
      const outputBytes = jsonStringByteLength(value, remaining);
      if (outputBytes > remaining) return refuse(address);
      used += outputBytes;
      decoded++;
      return value;
    },
    partialCoverage() {
      return limited
        ? {
            facet: "metadata_string_budget",
            status: "partial" as const,
            reason: `${exhausted}; charged ${used} bytes before limiting later reads`,
            examined,
            decoded,
          }
        : undefined;
    },
  };
}
