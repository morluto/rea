export interface TraceEvent {
  readonly metadataId?: number;
  readonly sequence: number;
  readonly thread?: bigint;
  readonly captureThread?: bigint;
  readonly stack?: number;
  readonly timestamp?: bigint;
  readonly activity?: Buffer;
  readonly payload?: Buffer;
}

export interface TraceEventType {
  readonly id: number;
  readonly provider: string;
  readonly eventId: number;
  readonly version?: number;
  readonly name?: string;
  readonly keywords?: bigint;
  readonly fields?: Buffer;
  readonly opcode?: number;
}

export type TraceObject = (at: number) => Buffer;

export const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value >>> 0);
  return bytes;
};
const u16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
export const u64 = (value: bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, value));
  return bytes;
};
export const utf16 = (text: string): Buffer =>
  Buffer.from(`${text}\0`, "utf16le");

const variable = (value: bigint): Buffer => {
  const bytes: number[] = [];
  let rest = BigInt.asUintN(64, value);
  do {
    const part = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest === 0n ? part : part | 0x80);
  } while (rest !== 0n);
  return Buffer.from(bytes);
};

const typeHeader = (
  name: string,
  version: number,
  readerVersion = version,
): Buffer =>
  Buffer.concat([
    Buffer.of(5, 5, 1),
    u32(version),
    u32(readerVersion),
    u32(name.length),
    Buffer.from(name),
    Buffer.of(6),
  ]);

export const block =
  (name: string, content: Buffer, readerVersion = 2): TraceObject =>
  (at) => {
    const head = Buffer.concat([
      typeHeader(name, 2, readerVersion),
      u32(content.length),
    ]);
    const padding = Buffer.alloc((4 - ((at + head.length) % 4)) % 4);
    return Buffer.concat([head, padding, content, Buffer.of(6)]);
  };

const blobHeader = (compressed: boolean): Buffer =>
  Buffer.concat([u16(20), u16(compressed ? 1 : 0), Buffer.alloc(16)]);

const EMPTY_GUID = Buffer.alloc(16);

const compressedEvents = (events: readonly TraceEvent[]): Buffer => {
  let sequence = 0;
  let timestamp = 0n;
  return Buffer.concat(
    events.map((event) => {
      const id = event.metadataId ?? 1;
      const time = event.timestamp ?? 1_000n;
      const payload = event.payload ?? Buffer.alloc(0);
      const parts = [
        Buffer.of(1 | 2 | 4 | 8 | 16 | 128),
        variable(BigInt(id)),
        variable(BigInt((event.sequence - sequence - 1) >>> 0)),
        variable(event.captureThread ?? 7n),
        variable(0n),
        variable(event.thread ?? 7n),
        variable(BigInt(event.stack ?? 0)),
        variable(time - timestamp),
        event.activity ?? EMPTY_GUID,
        variable(BigInt(payload.length)),
        payload,
      ];
      sequence = event.sequence;
      timestamp = time;
      return Buffer.concat(parts);
    }),
  );
};

const plainEvents = (events: readonly TraceEvent[]): Buffer =>
  Buffer.concat(
    events.map((event) => {
      const payload = event.payload ?? Buffer.alloc(0);
      const body = Buffer.concat([
        u32((event.metadataId ?? 1) | 0x80000000),
        u32(event.sequence),
        u64(event.thread ?? 7n),
        u64(event.captureThread ?? 7n),
        u32(0),
        u32(event.stack ?? 0),
        u64(event.timestamp ?? 1_000n),
        event.activity ?? EMPTY_GUID,
        EMPTY_GUID,
        u32(payload.length),
        payload,
      ]);
      return Buffer.concat([
        u32(body.length),
        body,
        Buffer.alloc((4 - (body.length % 4)) % 4),
      ]);
    }),
  );

export const eventBlock = (
  events: readonly TraceEvent[],
  compressed = true,
): TraceObject =>
  block(
    "EventBlock",
    Buffer.concat([
      blobHeader(compressed),
      compressed ? compressedEvents(events) : plainEvents(events),
    ]),
  );

export const metadataBlock = (
  types: readonly (TraceEventType | Buffer)[],
): TraceObject =>
  block(
    "MetadataBlock",
    Buffer.concat([
      blobHeader(true),
      ...types.map((type) => {
        const payload = Buffer.isBuffer(type)
          ? type
          : Buffer.concat([
              u32(type.id),
              utf16(type.provider),
              u32(type.eventId),
              utf16(type.name ?? ""),
              u64(type.keywords ?? 0n),
              u32(type.version ?? 1),
              u32(4),
              type.fields ?? u32(0),
              ...(type.opcode === undefined
                ? []
                : [u32(1), Buffer.of(1, type.opcode)]),
            ]);
        return Buffer.concat([
          Buffer.of(1 | 128),
          variable(0n),
          variable(0n),
          variable(BigInt(payload.length)),
          payload,
        ]);
      }),
    ]),
  );

export const sequencePoint = (
  threads: readonly (readonly [thread: bigint, sequence: number])[],
): TraceObject =>
  block(
    "SPBlock",
    Buffer.concat([
      u64(1_000n),
      u32(threads.length),
      ...threads.flatMap(([thread, sequence]) => [u64(thread), u32(sequence)]),
    ]),
  );

export const stackBlock = (): TraceObject =>
  block("StackBlock", Buffer.concat([u32(1), u32(1), u32(8), u64(0x1234n)]));

export const traceStream = (
  objects: readonly TraceObject[],
  { version = 4, pointerBytes = 8, end = Buffer.of(1) } = {},
): Buffer => {
  let bytes = Buffer.concat([
    Buffer.from("Nettrace"),
    u32(20),
    Buffer.from("!FastSerialization.1"),
    typeHeader("Trace", version),
    ...[2026, 12, 2, 22, 10, 20, 30, 400].map(u16),
    u64(1_000n),
    u64(10_000_000n),
    u32(pointerBytes),
    u32(4321),
    u32(12),
    u32(1_000_000),
    Buffer.of(6),
  ]);
  for (const object of objects)
    bytes = Buffer.concat([bytes, object(bytes.length)]);
  return Buffer.concat([bytes, end]);
};

export const RUNTIME_PROVIDER = "Microsoft-Windows-DotNETRuntime";

export const exceptionThrownType = {
  id: 1,
  provider: RUNTIME_PROVIDER,
  eventId: 80,
  keywords: 0x8000n,
};

export const exceptionThrownPayload = ({
  pointerBytes = 8,
  message = "fixture café 🚦",
} = {}): Buffer =>
  Buffer.concat([
    utf16("System.InvalidOperationException"),
    utf16(message),
    pointerBytes === 4 ? u32(0xfedcba98) : u64(0xfedcba9876543210n),
    u32(0x80131509),
    u16(16),
    u16(2),
  ]);

export const netTrace = (events: number): Buffer =>
  traceStream([
    metadataBlock([
      { id: 1, provider: RUNTIME_PROVIDER, eventId: 1, keywords: 1n },
    ]),
    eventBlock(
      Array.from({ length: events }, (_, index) => ({
        sequence: index + 1,
        timestamp: 1_000n + BigInt(index) * 10_000_000n,
        payload: Buffer.of(index & 0xff),
      })),
    ),
    sequencePoint([[7n, events]]),
  ]);
