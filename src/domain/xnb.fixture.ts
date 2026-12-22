export interface XnbFixtureOptions {
  readonly flags?: number;
  readonly version?: number;
  readonly platform?: string;
  readonly readers?: readonly (readonly [string | Buffer, number])[];
  readonly declaredReaders?: number;
  readonly afterReaders?: Buffer;
  readonly sizeDelta?: number;
}

export const XNB_FIXTURE_READER =
  "Example.Content.TextureReader, Example.Runtime";

const encoded = (value: number): Buffer => {
  const bytes: number[] = [];
  let rest = value >>> 0;
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  return Buffer.from([...bytes, rest]);
};

export const xnb = (options: XnbFixtureOptions = {}): Buffer => {
  const flags = options.flags ?? 0x01;
  const compressed = (flags & 0xc0) !== 0;
  const readers = options.readers ?? [
    [XNB_FIXTURE_READER, 0],
    [`Example.${"Long".repeat(40)}`, -2],
  ];
  const manifest = [encoded(options.declaredReaders ?? readers.length)];
  for (const [name, version] of readers) {
    const text = Buffer.from(name);
    const number = Buffer.alloc(4);
    number.writeInt32LE(version, 0);
    manifest.push(encoded(text.length), text, number);
  }
  manifest.push(options.afterReaders ?? Buffer.from([1, 1, 0xaa, 0xbb]));
  const payload = compressed
    ? Buffer.from([0xff, 0x12, 0x34, 0x56])
    : Buffer.concat(manifest);
  const header = Buffer.alloc(compressed ? 14 : 10);
  header.write(`XNB${options.platform ?? "w"}`, 0, "latin1");
  header[4] = options.version ?? 5;
  header[5] = flags;
  header.writeUInt32LE(
    header.length + payload.length + (options.sizeDelta ?? 0),
    6,
  );
  if (compressed) header.writeUInt32LE(0x4000, 10);
  return Buffer.concat([header, payload]);
};
