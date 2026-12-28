export const CACHED_KIND_BY_METHOD = new Map([
  ["server/discover", null],
  ["tools/list", "tools"],
  ["prompts/list", "prompts"],
  ["resources/list", "resources"],
  ["resources/templates/list", "resources"],
]);
export const LIST_CHANGED_PATTERN =
  /^notifications\/(tools|prompts|resources)\/list_changed$/;
export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES =
  "io.modelcontextprotocol/clientCapabilities";
const MAX_FRAME_LENGTH = 64 * 1024 * 1024;
export const readFrames = (
  stream,
  onLine,
  onEnd,
  maximum = MAX_FRAME_LENGTH,
) => {
  let buffered = "";
  let ended = false;
  const end = (failure, eof = false) => {
    if (ended) return;
    ended = true;
    onEnd(failure, eof);
  };
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk) => {
    let start = 0;
    while (!ended && start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const finish = newline < 0 ? chunk.length : newline;
      if (finish - start > maximum - buffered.length) {
        end(`MCP frame is longer than ${maximum} characters`);
        return;
      }
      buffered += chunk.slice(start, finish);
      if (newline < 0) return;
      const line = buffered.replace(/\r$/, "");
      buffered = "";
      if (line.trim() !== "") onLine(line);
      start = finish + 1;
    }
  });
  stream.on("end", () => end(undefined, true));
  stream.on("close", () => end(undefined));
  stream.on("error", end);
};

export const parseFrame = (line) => {
  try {
    const value = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
};

const hasId = (message) =>
  typeof message.id === "string" || typeof message.id === "number";
export const isRequest = (message) =>
  hasId(message) && typeof message.method === "string";
export const isResponse = (message) =>
  hasId(message) && message.method === undefined;
export const idKey = (id) => JSON.stringify(id);
export const requestIdsOf = (message) =>
  Array.isArray(message)
    ? message.filter((m) => m && isRequest(m)).map((m) => m.id)
    : [];

export const listEntryKey = (message) => {
  if (!CACHED_KIND_BY_METHOD.has(message.method)) return undefined;
  const { _meta, ...params } = message.params ?? {};
  void _meta;
  return `${message.method} ${JSON.stringify(params)}`;
};

export const text = (value) =>
  value instanceof Error ? value.message : String(value);

const INTERNAL_ERROR = -32_603;
export class StdioReplies {
  constructor(output) {
    this.output = output;
  }

  replyCompletion(message, protocolVersion) {
    const version =
      message.params?._meta?.[META_PROTOCOL_VERSION] ?? protocolVersion;
    this.replyResult(
      message.id,
      version === "2026-07-28" ? { resultType: "complete" } : {},
    );
  }

  replyResult(id, result) {
    this.replyResultText(id, JSON.stringify(result));
  }

  replyResultText(id, resultText) {
    this.writeToClient(
      `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultText}}`,
    );
  }

  replyError(id, message) {
    this.writeToClient(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: INTERNAL_ERROR, message },
      }),
    );
  }

  notifyListChanged(kind) {
    this.writeToClient(
      JSON.stringify({
        jsonrpc: "2.0",
        method: `notifications/${kind}/list_changed`,
      }),
    );
  }

  writeToClient(line) {
    if (this.output.destroyed || this.output.writableEnded) return;
    this.output.write(`${line}\n`);
  }
}
