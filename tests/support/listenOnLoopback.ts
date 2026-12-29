import { once } from "node:events";
import type { AddressInfo, Server } from "node:net";

export const listenOnLoopback = async (
  server: Server,
): Promise<AddressInfo> => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Expected a TCP listener address");
  return address;
};
