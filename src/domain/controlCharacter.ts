/** Whether a string contains an ASCII control character (below 0x20 or 0x7f). */
export const hasControlCharacter = (name: string): boolean => {
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};
