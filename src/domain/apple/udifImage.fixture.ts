const TRAILER_BYTES = 512;
const CONTENT_BYTES = 1024;

export const unsignedUdifImage = (): Buffer => {
  const trailer = Buffer.alloc(TRAILER_BYTES);
  trailer.write("koly", "latin1");
  trailer.writeUInt32BE(4, 4);
  return Buffer.concat([Buffer.alloc(CONTENT_BYTES, 0x11), trailer]);
};

const withSignature = (
  image: Buffer,
  start: number,
  signature: Buffer,
): Buffer => {
  const trailer = Buffer.from(image.subarray(-TRAILER_BYTES));
  trailer.writeBigUInt64BE(BigInt(start), 296);
  trailer.writeBigUInt64BE(BigInt(signature.length), 304);
  return Buffer.concat([image.subarray(0, start), signature, trailer]);
};

export const signedUdifImage = (slots = 1): Buffer => {
  const indexEnd = 12 + slots * 8;
  const signature = Buffer.alloc(indexEnd + 8);
  signature.writeUInt32BE(0xfade0cc0, 0);
  signature.writeUInt32BE(signature.length, 4);
  signature.writeUInt32BE(slots, 8);
  for (let entry = 12; entry < indexEnd; entry += 8)
    signature.writeUInt32BE(indexEnd, entry + 4);
  signature.writeUInt32BE(0xfade0c02, indexEnd);
  signature.writeUInt32BE(8, indexEnd + 4);
  return withSignature(unsignedUdifImage(), CONTENT_BYTES, signature);
};

export const withTicketSlot = (image: Buffer, ticket: Buffer): Buffer => {
  const trailer = image.length - TRAILER_BYTES;
  const start = Number(image.readBigUInt64BE(trailer + 296));
  const signature = Buffer.from(image.subarray(start, trailer));
  const slots = signature.readUInt32BE(8);
  const indexEnd = 12 + slots * 8;
  for (let entry = 12; entry < indexEnd; entry += 8)
    signature.writeUInt32BE(signature.readUInt32BE(entry + 4) + 8, entry + 4);
  const [entry, wrapper] = [Buffer.alloc(8), Buffer.alloc(8)];
  entry.writeUInt32BE(0x10002, 0);
  entry.writeUInt32BE(signature.length + 8, 4);
  wrapper.writeUInt32BE(0xfade0b01, 0);
  wrapper.writeUInt32BE(ticket.length + 8, 4);
  const stapled = Buffer.concat([
    signature.subarray(0, indexEnd),
    entry,
    signature.subarray(indexEnd),
    wrapper,
    ticket,
  ]);
  stapled.writeUInt32BE(stapled.length, 4);
  stapled.writeUInt32BE(slots + 1, 8);
  return withSignature(image, start, stapled);
};
