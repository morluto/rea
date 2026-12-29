import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { onTestFinished } from "vitest";
import { listenOnLoopback } from "./listenOnLoopback.js";

const closeHttpServer = async (server: Server): Promise<void> => {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
};

export const serveOnLoopback = async (
  handler: RequestListener,
): Promise<string> => {
  const server = createServer(handler);
  const { port } = await listenOnLoopback(server);
  onTestFinished(() => closeHttpServer(server));
  return `http://127.0.0.1:${String(port)}`;
};
