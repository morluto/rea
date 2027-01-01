import { createHmac } from "node:crypto";

export const cutterBridgeMac = (
  token: string,
  parts: readonly [string, ...string[]],
): Buffer => {
  const mac = createHmac("sha256", token);
  for (const part of parts) mac.update(part);
  return mac.digest();
};
