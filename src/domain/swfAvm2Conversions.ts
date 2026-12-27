export const conversions = new Map<number, string>([
  [0x71, "AVM2.esc_xelem"],
  [0x72, "AVM2.esc_xattr"],
  [0x73, "int"],
  [0x74, "uint"],
  [0x75, "Number"],
  [0x76, "Boolean"],
  [0x77, "AVM2.convert_o"],
  [0x78, "AVM2.checkfilter"],
  [0x81, "Boolean"],
  [0x83, "int"],
  [0x84, "Number"],
  [0x88, "uint"],
]);

export type NumericUpdate = { numeric: "int" | "Number"; delta: "+" | "-" };

export const stackUpdates = new Map<number, NumericUpdate>([
  [0x91, { numeric: "Number", delta: "+" }],
  [0x93, { numeric: "Number", delta: "-" }],
  [0xc0, { numeric: "int", delta: "+" }],
  [0xc1, { numeric: "int", delta: "-" }],
]);
