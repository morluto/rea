import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import { parseFirmwareVectorTable } from "../firmware/firmwareVectorTableParser.js";
import { parseSvdInterruptMap } from "../firmware/firmwareSvdInterrupts.js";

it("continues large firmware vector label pages in slot order", () => {
  const tableBytes = Buffer.alloc(56 * 4);
  tableBytes.writeUInt32LE(0x20020000, 0);
  tableBytes.writeUInt32LE(0x08000081, 4);
  for (let slot = 16; slot < 56; slot++)
    tableBytes.writeUInt32LE(0x08000101, slot * 4);
  const label = (irq: number) => `IRQ_${irq}_${"x".repeat(32_000)}`;
  const svd = parseSvdInterruptMap(
    "<device><peripherals><peripheral><name>IO</name>" +
      Array.from(
        { length: 40 },
        (_, irq) =>
          `<interrupt><name>${label(irq)}</name><value>${irq}</value></interrupt>`,
      ).join("") +
      "</peripheral></peripherals></device>",
    { maxExpandedChars: 4 * 1024 * 1024 },
  );
  if (!svd.ok) throw svd.error;
  const parsed = parseFirmwareVectorTable({
    artifact: {
      path: "/fixture.bin",
      sha256: "a".repeat(64),
      bytes: tableBytes.length,
    },
    architecture: "armv8-m.main",
    baseAddressHex: "0x08000000",
    vectorTableOffset: 0,
    maxEntries: 56,
    tableBytes,
    svdSupplied: true,
    svdMap: svd.value.byIrq,
    svdSkipped: svd.value.skipped,
  });
  if (!parsed.ok) throw parsed.error;
  const report = parsed.value;
  const expected = Array.from({ length: 56 }, (_, index) => index);
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "inspect_firmware_vector_table",
    normalizedResult: report,
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(source, {
      kind: "firmware-vector-table",
      collection: "arm_entries",
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "firmware-vector-table")
      throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  expect(first.coverage.total).toBe(expected.length);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected continuation");
  const second = read(next);
  expect(second.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  const delivered = [...first.items, ...second.items];
  for (let irq = 0; irq < 40; irq++) {
    expect(delivered[16 + irq]).toMatchObject({
      slot_index: 16 + irq,
      irq_number: irq,
      name: label(irq),
      name_basis: "explicit_profile",
      peripheral_name: "IO",
    });
  }
  expect(delivered.map((row) => row.source_index)).toEqual(expected);
});
