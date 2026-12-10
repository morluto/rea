/**
 * Ghidra language IDs for Cortex-M programs; other ARM variants do not share
 * the Cortex-M memory map. The domain classifier takes the provider-neutral
 * fact this computes, never a Ghidra language ID.
 */
const CORTEX_M_LANGUAGE_ID = /^ARM:(?:LE|BE):32:(?:Cortex|v8-m)$/;

/** Whether a Ghidra language ID names a Cortex-M program. */
export const isCortexMLanguageId = (languageId: string): boolean =>
  CORTEX_M_LANGUAGE_ID.test(languageId);
