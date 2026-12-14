export const write16 = (
  bytes: Buffer,
  offset: number,
  value: number,
  little: boolean,
): void => {
  if (little) bytes.writeUInt16LE(value, offset);
  else bytes.writeUInt16BE(value, offset);
};

export const write32 = (
  bytes: Buffer,
  offset: number,
  value: number,
  little: boolean,
): void => {
  if (little) bytes.writeUInt32LE(value, offset);
  else bytes.writeUInt32BE(value, offset);
};

export const writeWrapped32: typeof write32 = (bytes, offset, value, little) =>
  write32(bytes, offset, value >>> 0, little);

export const write64 = (
  bytes: Buffer,
  offset: number,
  value: number | bigint,
  little: boolean,
): void => {
  if (little) bytes.writeBigUInt64LE(BigInt(value), offset);
  else bytes.writeBigUInt64BE(BigInt(value), offset);
};

export const writeWord = (
  bytes: Buffer,
  offset: number,
  value: number | bigint,
  bits: 32 | 64,
  little: boolean,
): void => {
  if (bits === 64) write64(bytes, offset, value, little);
  else write32(bytes, offset, Number(value), little);
};

/** Wrap 32-bit fixture words as unsigned, keeping 64-bit words range-checked. */
export const writeWrappedWord: typeof writeWord = (
  bytes,
  offset,
  value,
  bits,
  little,
) =>
  writeWord(
    bytes,
    offset,
    bits === 64 ? value : Number(value) >>> 0,
    bits,
    little,
  );

/** Bind the fixture's buffer, word width and byte order. */
export const integerWriter = (
  bytes: Buffer,
  bits: 32 | 64,
  little: boolean,
) => ({
  u16: (offset: number, value: number) => write16(bytes, offset, value, little),
  u32: (offset: number, value: number) => write32(bytes, offset, value, little),
  u64: (offset: number, value: number | bigint) =>
    write64(bytes, offset, value, little),
  ptr: (offset: number, value: number | bigint) =>
    writeWord(bytes, offset, value, bits, little),
});

export const uint16LE = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};

export const int16LE = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16LE(value);
  return bytes;
};

export const uint32LE = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

export const uint32BE = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

export const int32LE = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};

export const uint64LE = (value: number | bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

/** Encode a nonnegative fixture integer as unsigned LEB128. */
export const encodeUleb = (value: number | bigint): Buffer => {
  const bytes: number[] = [];
  let rest = BigInt(value);
  do {
    let byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (rest !== 0n);
  return Buffer.from(bytes);
};

/** Emit the signed LEB128 bytes of a fixture's 32-bit value. */
export const writeSleb = (
  value: number,
  emit: (byte: number) => void,
): void => {
  for (;;) {
    const byte = value & 0x7f;
    value >>= 7;
    const complete = value === ((byte & 0x40) === 0 ? 0 : -1);
    emit(complete ? byte : byte | 0x80);
    if (complete) return;
  }
};
