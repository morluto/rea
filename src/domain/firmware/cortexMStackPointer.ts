export const CORTEX_M_VECTOR_TABLE_ALIGNMENT = 128;

export const isCortexMSramPointer = (sp: number): boolean =>
  (sp & 3) === 0 &&
  ((sp >= 0x20000100 && sp <= 0x40000000) ||
    (sp >= 0x10000100 && sp <= 0x10040000));
