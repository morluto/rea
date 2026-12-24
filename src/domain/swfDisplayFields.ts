export const afterMatrix = (bytes: Buffer, offset: number): number => {
  let bit = offset * 8;
  const read = (count: number) => {
    let n = 0;
    for (let i = 0; i < count; i++, bit++) {
      const b = bytes[Math.floor(bit / 8)];
      if (b === undefined) return Number.NaN;
      n = 2 * n + ((b >> (7 - (bit & 7))) & 1);
    }
    return n;
  };
  const pair = () => {
    const width = read(5);
    bit += 2 * width;
  };
  if (read(1)) pair();
  if (read(1)) pair();
  pair();
  return Number.isFinite(bit) ? Math.ceil(bit / 8) : bytes.length;
};
