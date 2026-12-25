export const name16 = (text: string): Buffer => {
  const bytes = Buffer.alloc(16);
  bytes.write(text, 0, "utf8");
  return bytes;
};
