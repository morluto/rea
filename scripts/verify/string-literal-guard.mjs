/**
 * @param {string} source
 * @param {string} text
 */
export const mayContainStringText = (source, text) => {
  if (source.includes(text)) return true;
  if (!source.includes("\\")) return false;
  const encodedOrContinued = /\\[ux0-9\r\n\u2028\u2029]/u;
  return (
    encodedOrContinued.test(source) ||
    source.replaceAll("\\", "").includes(text)
  );
};
