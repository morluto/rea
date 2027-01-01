import { expect, it } from "vitest";
import {
  DEFAULT_APKTOOL_DECODE_OUTPUT_BYTES,
  MAX_APKTOOL_DECODE_OUTPUT_BYTES,
} from "../domain/apktool/apktoolResourceAnalysis.js";
import {
  DEFAULT_ASSETUTIL_OUTPUT_BYTES,
  MAX_ASSETUTIL_OUTPUT_BYTES,
} from "../domain/apple/appleAssetCatalog.js";
import { runWithAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import {
  producerOutputBytesLimit,
  resolveProducerOutputBytes,
} from "./producerOutputBytes.js";

const ceilings = [
  {
    name: "apktool",
    defaultValue: DEFAULT_APKTOOL_DECODE_OUTPUT_BYTES,
    maximum: MAX_APKTOOL_DECODE_OUTPUT_BYTES,
  },
  {
    name: "assetutil",
    defaultValue: DEFAULT_ASSETUTIL_OUTPUT_BYTES,
    maximum: MAX_ASSETUTIL_OUTPUT_BYTES,
  },
] as const;

for (const ceiling of ceilings) {
  const { name, maximum } = ceiling;
  it.each(["runtime", "setting"] as const)(
    `clamps ${name} output above its maximum from %s`,
    (source) => {
      const above = maximum + 1;
      const resolved =
        source === "runtime"
          ? runWithAnalysisOperationSnapshot(
              { revision: 1, overrides: { "producer.output_bytes": above } },
              () => resolveProducerOutputBytes(undefined, {}, ceiling),
            )
          : resolveProducerOutputBytes(
              undefined,
              { REA_PRODUCER_OUTPUT_BYTES: String(above) },
              ceiling,
            );
      if (!resolved.ok) throw resolved.error;
      expect(resolved.value).toEqual({ value: maximum, source });
      expect(producerOutputBytesLimit(resolved.value, maximum)).toMatchObject({
        setting: "producer.output_bytes",
        effective_value: maximum,
        source,
        maximum,
      });
    },
  );
}
