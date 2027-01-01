export function buildDosMzFixture() {
  const headerBytes = 64;
  const moduleBytes = 128;
  const bytes = Buffer.alloc(headerBytes + moduleBytes);
  const word = (offset, value) => bytes.writeUInt16LE(value, offset);
  word(0, 0x5a4d);
  word(2, bytes.length);
  word(4, 1);
  word(6, 1);
  word(8, headerBytes / 16);
  word(10, 0);
  word(12, 0xffff);
  word(14, 8);
  word(16, 0x100);
  word(20, 0);
  word(22, 0);
  word(24, 0x1c);
  word(0x1c, 9);
  word(0x1e, 0);
  bytes.set(
    [
      0xb8, 0x34, 0x12, 0xe8, 0x1a, 0x00, 0x9a, 0x00, 0x00, 0x04, 0x00, 0x74,
      0x53, 0xc3,
    ],
    headerBytes,
  );
  bytes.set([0xb8, 0x00, 0x4c, 0xcd, 0x21, 0xc3], headerBytes + 0x60);
  bytes.set([0xfe, 0x00, 0x40, 0xc3], headerBytes + 0x20); // INC byte [BX+SI]; INC AX; RET.
  bytes.set([0x05, 0x02, 0x00, 0xcb], headerBytes + 0x40); // ADD AX,2; RETF.
  return {
    bytes,
    header_bytes: headerBytes,
    module_bytes: moduleBytes,
    load_segment: 0x1000,
    entry_offset: 0,
    near_offset: 0x20,
    far_offset: 0x40,
    near_call_offset: 3,
    far_call_offset: 6,
    relocation_offset: 9,
    entry_first_bytes: 14,
    entry_tail_offset: 0x60,
    entry_tail_bytes: 6,
    near_body_bytes: 4,
    far_body_bytes: 4,
  };
}
