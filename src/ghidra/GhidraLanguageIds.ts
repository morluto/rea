const CORTEX_M_LANGUAGE_ID = /^ARM:(?:LE|BE):32:(?:Cortex|v8-m)$/;

export const isCortexMLanguageId = (languageId: string): boolean =>
  CORTEX_M_LANGUAGE_ID.test(languageId);
