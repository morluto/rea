export const FRIDA_REMOTE_ADDRESS_CHARSET = /^[^?@#\x2f\s\x00-\x1f\x7f]+$/u;

export const isValidFridaRemoteAddress = (address: string): boolean => {
  if (address.length === 0 || address.length > 2048) return false;
  if (!FRIDA_REMOTE_ADDRESS_CHARSET.test(address)) return false;
  if (address.endsWith(":")) return false;
  try {
    const parsed = new URL(`tcp://${address}`);
    const port = parsed.port === "" ? undefined : Number(parsed.port);
    return (
      parsed.hostname.length > 0 &&
      (port === undefined || (port > 0 && port <= 65_535)) &&
      parsed.username.length === 0 &&
      parsed.password.length === 0 &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.search.length === 0 &&
      parsed.hash.length === 0
    );
  } catch {
    return false;
  }
};
