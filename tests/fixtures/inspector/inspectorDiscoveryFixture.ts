import { createServer } from "node:http";

/** Discovery for a single local test target. Each test owns its WebSocket behavior. */
export const createInspectorDiscoveryFixture = (
  scriptUrl: string,
  { targetId = "fixture", v8Version = "fixture" } = {},
) => {
  const endpoint = () => {
    const address = server.address();
    return address === null || typeof address === "string"
      ? undefined
      : `http://127.0.0.1:${String(address.port)}`;
  };
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/json/version") {
      response.end(
        JSON.stringify({
          Browser: "Node.js/v24.18.0",
          "Protocol-Version": "1.3",
          "V8-Version": v8Version,
        }),
      );
      return;
    }
    if (request.url === "/json/list") {
      const url = endpoint();
      if (url === undefined) {
        response.writeHead(500).end();
        return;
      }
      response.end(
        JSON.stringify([
          {
            id: targetId,
            type: "node",
            url: scriptUrl,
            attached: false,
            webSocketDebuggerUrl: `${url.replace("http:", "ws:")}/${targetId}`,
          },
        ]),
      );
      return;
    }
    response.writeHead(404).end();
  });
  return {
    server,
    async listen() {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const url = endpoint();
      if (url === undefined)
        throw new Error("Inspector fixture did not bind a TCP port");
      return url;
    },
  };
};
