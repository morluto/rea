/**
 * Synthetic MetaTrader `.ex4` and `.ex5` programs. Not compiled by MetaEditor: the header
 * follows the layout `mqlProgram.ts` documents, and the body and payloads are
 * placeholder bytes.
 */
import {
  MQL_PROGRAM_HEADER_BYTES,
  MQL_PROGRAM_RESOURCE_RECORD_BYTES,
} from "./mqlProgram.js";

export interface MqlFixtureResource {
  readonly name: string;
  readonly payload: Buffer;
  readonly unpackedSize?: number;
  readonly kind?: number;
  readonly recordIndex?: number;
}

export interface MqlFixtureOptions {
  readonly container?: "ex4" | "ex5";
  readonly programType?: number;
  readonly build?: number;
  readonly copyright?: string;
  readonly link?: string;
  readonly version?: string;
  readonly body?: Buffer;
  readonly resources?: readonly MqlFixtureResource[];
}

const align16 = (length: number): number => (length + 15) & ~15;

const writeSlot = (header: Buffer, offset: number, text: string): void => {
  header.write(text, offset, "utf16le");
};

/** An EX4 or EX5 program with the given header facts, body and resources. */
export const mqlProgram = (options: MqlFixtureOptions = {}): Buffer => {
  const ex4 = options.container === "ex4";
  const header = Buffer.alloc(MQL_PROGRAM_HEADER_BYTES);
  header.write(ex4 ? "EX-" : "EX5", 0, "latin1");
  header.writeUInt8(options.programType ?? 2, 3);
  header.writeUInt16LE(ex4 ? 112 : 113, 0x04);
  header.writeUInt16LE(options.build ?? (ex4 ? 2421 : 6275), 0x06);
  header.writeUInt32LE(0x400, 0x08);
  header.writeUInt16LE(1, 0x0e);
  header.writeUInt32LE(1252, 0x10);
  writeSlot(header, 0xa8, options.copyright ?? "Copyright 2026, Example");
  writeSlot(header, 0x1a8, options.link ?? "https://example.test");
  writeSlot(header, 0x2a8, options.version ?? "1.00");
  const body = options.body ?? Buffer.from("opaque-body-bytes");
  const resources = options.resources ?? [];
  if (resources.length === 0) return Buffer.concat([header, body]);

  const table = Buffer.alloc(
    resources.length * MQL_PROGRAM_RESOURCE_RECORD_BYTES,
  );
  const payloads: Buffer[] = [];
  let payloadOffset = 0;
  resources.forEach((resource, index) => {
    const record = index * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
    table.writeUInt32LE(payloadOffset, record);
    table.writeUInt32LE(
      resource.unpackedSize ?? resource.payload.length * 2,
      record + 0x04,
    );
    table.writeUInt32LE(resource.payload.length, record + 0x08);
    table.writeUInt32LE(resource.kind ?? 2, record + 0x0c);
    table.writeUInt32LE(
      resource.recordIndex ?? resources.length - 1 - index,
      record + 0x10,
    );
    table.write(resource.name, record + 0x1c, "utf16le");
    const padded = Buffer.alloc(align16(resource.payload.length));
    resource.payload.copy(padded);
    payloads.push(padded);
    payloadOffset += padded.length;
  });
  const tableOffset = header.length + body.length;
  header.writeUInt32LE(resources.length, 0x14);
  header.writeUInt32LE(tableOffset, 0x18);
  header.writeUInt32LE(table.length + payloadOffset, 0x1c);
  return Buffer.concat([header, body, table, ...payloads]);
};
