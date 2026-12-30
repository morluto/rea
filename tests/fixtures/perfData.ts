export const PERF_ATTR_BYTES = 128;
export const PERF_STRIDE = PERF_ATTR_BYTES + 16;
export const PERF_HEADER_BYTES = 0x68;
export const PERF_HEADER_BYTES_WITHOUT_FEATURES = 0x48;
export const PERF_ATTR_FLAG_FREQ = 0x400;

const bigEndianFlags = (flags: bigint): bigint => {
  let swapped = 0n;
  for (let bit = 0n; bit < 64n; bit += 1n)
    if (((flags >> bit) & 1n) === 1n) swapped |= 1n << (63n - bit);
  return swapped;
};

export interface PerfEntry {
  readonly type: number;
  readonly config: number;
  readonly samplePeriod: number;
  readonly sampleType: number;
  readonly readFormat: number;
  readonly freq: boolean;
  readonly ids: readonly number[];
}

export interface PerfRecordingOptions {
  readonly little?: boolean;
  readonly entries?: readonly PerfEntry[];
  readonly headerBytes?: number;
  readonly attrBytes?: number;
  readonly data?: Buffer;
}

export const perfWord = (value: bigint, little = true): Buffer => {
  const bytes = Buffer.alloc(8);
  if (little) bytes.writeBigUInt64LE(value);
  else bytes.writeBigUInt64BE(value);
  return bytes;
};

const u32 = (value: number, little: boolean): Buffer => {
  const bytes = Buffer.alloc(4);
  if (little) bytes.writeUInt32LE(value, 0);
  else bytes.writeUInt32BE(value, 0);
  return bytes;
};

export const perfRecord = (
  type: number,
  payload: Buffer,
  little = true,
): Buffer => {
  const header = Buffer.alloc(8);
  u32(type, little).copy(header);
  const size = header.length + payload.length;
  if (little) header.writeUInt16LE(size, 6);
  else header.writeUInt16BE(size, 6);
  return Buffer.concat([header, payload]);
};

const entry = (
  fields: PerfEntry,
  little: boolean,
  attrBytes: number,
  idsAt: number,
): Buffer => {
  const bytes = Buffer.alloc(attrBytes + 16);
  u32(fields.type, little).copy(bytes, 0x00);
  u32(attrBytes, little).copy(bytes, 0x04);
  perfWord(BigInt(fields.config), little).copy(bytes, 0x08);
  perfWord(BigInt(fields.samplePeriod), little).copy(bytes, 0x10);
  perfWord(BigInt(fields.sampleType), little).copy(bytes, 0x18);
  perfWord(BigInt(fields.readFormat), little).copy(bytes, 0x20);
  const flags = fields.freq ? BigInt(PERF_ATTR_FLAG_FREQ) : 0n;
  perfWord(little ? flags : bigEndianFlags(flags), little).copy(bytes, 0x28);
  perfWord(BigInt(idsAt), little).copy(bytes, attrBytes);
  return bytes;
};

export const perfEntry = (overrides: Partial<PerfEntry> = {}): PerfEntry => ({
  type: 0,
  config: 0,
  samplePeriod: 1000,
  sampleType: 0,
  readFormat: 1,
  freq: false,
  ids: [7],
  ...overrides,
});

export const buildPerfRecording = (
  options: PerfRecordingOptions = {},
): Buffer => {
  const little = options.little ?? true;
  const entries = options.entries ?? [perfEntry()];
  const headerBytes = options.headerBytes ?? PERF_HEADER_BYTES;
  const attrBytes = options.attrBytes ?? PERF_ATTR_BYTES;
  const stride = attrBytes + 16;
  const idsStart = headerBytes + entries.length * stride;
  let idsCursor = idsStart;
  const attributes: Buffer[] = [];
  const idBlocks: Buffer[] = [];
  for (const fields of entries) {
    const ids = Buffer.concat(
      fields.ids.map((id) => perfWord(BigInt(id), little)),
    );
    const block = entry(fields, little, attrBytes, idsCursor);
    perfWord(BigInt(ids.length), little).copy(block, attrBytes + 8);
    attributes.push(block);
    idBlocks.push(ids);
    idsCursor += ids.length;
  }
  const attrSection = Buffer.concat(attributes);
  const idSection = Buffer.concat(idBlocks);
  const dataOffset = idsStart + idSection.length;
  const data = options.data ?? perfRecord(68, Buffer.alloc(0), little);
  const magic = little ? "PERFILE2" : "2ELIFREP";
  const header = Buffer.concat([
    Buffer.from(magic, "latin1"),
    perfWord(BigInt(headerBytes), little),
    perfWord(BigInt(stride), little),
    perfWord(BigInt(headerBytes), little),
    perfWord(BigInt(attrSection.length), little),
    perfWord(BigInt(dataOffset), little),
    perfWord(BigInt(data.length), little),
    perfWord(0n, little),
    perfWord(0n, little),
  ]);
  return Buffer.concat([
    header,
    Buffer.alloc(headerBytes - header.length),
    attrSection,
    idSection,
    data,
  ]);
};

export const buildTimedPerfRecording = (): Buffer =>
  buildPerfRecording({
    entries: [
      perfEntry({ sampleType: 4 }),
      perfEntry({
        type: 1,
        config: 3,
        sampleType: 4,
        samplePeriod: 4000,
        freq: true,
        ids: [8],
      }),
    ],
    data: Buffer.concat([
      perfRecord(9, perfWord(9007199254740993n)),
      perfRecord(2, Buffer.concat([perfWord(8n), perfWord(11n)])),
      perfRecord(13, perfWord(5n)),
    ]),
  });
