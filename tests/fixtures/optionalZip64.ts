/** Give a small classic writer's archive the optional ZIP64 tail torch.save emits. */
export const optionalZip64Archive = (
  input: Uint8Array,
  {
    firstRecordBytes,
    comment = Buffer.alloc(0),
    extensionBytes = 0,
  }: {
    readonly firstRecordBytes?: number;
    readonly comment?: Uint8Array;
    readonly extensionBytes?: number;
  } = {},
) => {
  let classic = Buffer.from(input);
  let end = classic.length - 22;
  if (
    classic.readUInt32LE(end) !== 0x06054b50 ||
    classic.readUInt16LE(end + 20)
  )
    throw new Error("Fixture requires a comment-free classic ZIP");
  const directory = classic.readUInt32LE(end + 16);
  if (firstRecordBytes !== undefined) {
    const name = classic.readUInt16LE(directory + 28);
    const oldLength =
      46 +
      name +
      classic.readUInt16LE(directory + 30) +
      classic.readUInt16LE(directory + 32);
    const extraLength = firstRecordBytes - 46 - name;
    if (extraLength < 0 || (extraLength > 0 && extraLength < 4))
      throw new Error("First filename cannot fit the selected CEN length");
    const first = Buffer.alloc(firstRecordBytes);
    classic.copy(first, 0, directory, directory + 46 + name);
    first.writeUInt16LE(extraLength, 30);
    first.writeUInt16LE(0, 32);
    if (extraLength) {
      first.writeUInt16LE(0xcafe, 46 + name);
      first.writeUInt16LE(extraLength - 4, 48 + name);
    }
    const delta = firstRecordBytes - oldLength;
    classic = Buffer.concat([
      classic.subarray(0, directory),
      first,
      classic.subarray(directory + oldLength),
    ]);
    end += delta;
    classic.writeUInt32LE(classic.readUInt32LE(end + 12) + delta, end + 12);
  }
  const record = end;
  const wide = Buffer.alloc(56 + extensionBytes + 20);
  wide.writeUInt32LE(0x06064b50);
  wide.writeBigUInt64LE(44n + BigInt(extensionBytes), 4);
  wide.writeUInt16LE(45, 12);
  wide.writeUInt16LE(45, 14);
  wide.writeBigUInt64LE(BigInt(classic.readUInt16LE(end + 8)), 24);
  wide.writeBigUInt64LE(BigInt(classic.readUInt16LE(end + 10)), 32);
  wide.writeBigUInt64LE(BigInt(classic.readUInt32LE(end + 12)), 40);
  wide.writeBigUInt64LE(BigInt(directory), 48);
  if (extensionBytes) {
    wide.writeUInt16LE(0xfffe, 56);
    wide.writeUInt32LE(extensionBytes - 6, 58);
  }
  const locator = 56 + extensionBytes;
  wide.writeUInt32LE(0x07064b50, locator);
  wide.writeBigUInt64LE(BigInt(record), locator + 8);
  wide.writeUInt32LE(1, locator + 16);
  const footer = Buffer.from(classic.subarray(end));
  footer.writeUInt16LE(comment.length, 20);
  return {
    bytes: Buffer.concat([classic.subarray(0, end), wide, footer, comment]),
    directory,
    record,
    locator: record + locator,
    end: record + wide.length,
  };
};

/** A classic ZIP comment can contain ZIP-like records without another directory. */
export const zip64TailInsideClassicComment = (input: Uint8Array): Buffer => {
  const classic = Buffer.from(input);
  const optional = optionalZip64Archive(classic);
  const tail = Buffer.from(optional.bytes.subarray(optional.record));
  const marker = Buffer.from("comment!");
  const directory = classic.length;
  const record = directory + marker.length;
  tail.writeBigUInt64LE(BigInt(marker.length), 40);
  tail.writeBigUInt64LE(BigInt(directory), 48);
  tail.writeBigUInt64LE(BigInt(record), 56 + 8);
  tail.writeUInt32LE(marker.length, 76 + 12);
  tail.writeUInt32LE(directory, 76 + 16);
  const comment = Buffer.concat([marker, tail]);
  classic.writeUInt16LE(comment.length, classic.length - 2);
  return Buffer.concat([classic, comment]);
};
