import {
  DXBC_HEADER_BYTES,
  DXBC_MAGIC,
  readDxbcHeader,
} from "../domain/dxbc.js";
import {
  SPIRV_HEADER_BYTES,
  SPIRV_MAGICS,
  readSpirvHeader,
} from "../domain/spirv.js";
import type { Budget } from "../domain/budget.js";
import { captureParseFailure } from "../domain/parseFailure.js";
import { gpuObject } from "./GpuObject.js";
import type { GpuSource } from "./GpuSource.js";

export interface ShaderSection {
  readonly index: number;
  readonly name: string | null;
  readonly offset: number;
  readonly size: number;
}

export const SHADER_HEADER_OVERLAP =
  Math.max(DXBC_HEADER_BYTES, SPIRV_HEADER_BYTES) - 1;

export function* shaderCandidates(
  source: GpuSource,
  section: ShaderSection,
  {
    position,
    bytes,
    starts,
  }: { position: number; bytes: Buffer; starts: number },
  visits: Budget,
) {
  for (const magic of [DXBC_MAGIC, ...SPIRV_MAGICS]) {
    for (
      let at = bytes.indexOf(magic);
      at >= 0 && at < starts;
      at = bytes.indexOf(magic, at + 1)
    ) {
      const dxbc = magic === DXBC_MAGIC;
      const length = dxbc ? DXBC_HEADER_BYTES : SPIRV_HEADER_BYTES;
      if (at + length > bytes.length) continue;
      if (!visits.tryCharge(1)) {
        yield null;
        return;
      }
      const header = bytes.subarray(at, at + length);
      const remaining = section.size - position - at;
      const parsed = captureParseFailure(() =>
        dxbc ? readDxbcHeader(header) : readSpirvHeader(header),
      );
      if (!parsed.ok) continue;
      const facts = parsed.value;
      if (
        "part_count" in facts &&
        (facts.part_count === 0 || facts.total_size > remaining)
      )
        continue;
      const offset = section.offset + position + at;
      const row = gpuObject(source, {
        kind: dxbc ? "dxbc-candidate" : "spirv-candidate",
        offset,
        size: "total_size" in facts ? facts.total_size : length,
        metadata: { offset, size: length },
      });
      row.id += `:${row.kind}:${String(section.index)}`;
      row.location.section_index = section.index;
      row.location.section_name = section.name;
      row.decoded_size = null;
      row.limitations.push(
        dxbc
          ? "DXBC header candidate. The declared extent fits the section. Parts and payloads were not inspected."
          : "SPIR-V header candidate. Only the header range is known because SPIR-V declares no module length.",
      );
      yield row;
    }
  }
}
