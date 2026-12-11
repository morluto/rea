import readline from "node:readline";
import { asReaError } from "../errors.mjs";
import { NAME, VERSION } from "../meta.mjs";
import { TOOLS, invoke } from "../tools.mjs";

export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

export function createHandler(ctx) {
  return async (msg) => {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
      return fail(msg?.id ?? null, -32600, "Invalid Request");
    const hasId = msg.id !== undefined;
    const { id, method, params } = msg;
    if (!hasId) return null; // notifications (initialized, cancelled…) need no reply
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return ok(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: NAME, version: VERSION },
          instructions: "Evidence-first reverse engineering. Every call needs a lawful 'basis'. Read normalized_result, coverage, limitations and unknowns before concluding anything.",
        });
      }
      case "ping": return ok(id, {});
      case "tools/list":
        return ok(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const name = params?.name;
        if (!TOOLS.some((t) => t.name === name)) return fail(id, -32602, "Unknown tool: call tools/list for the advertised operations.");
        try {
          const ev = await invoke(name, params.arguments ?? {}, ctx);
          return ok(id, { content: [{ type: "text", text: JSON.stringify(ev) }], structuredContent: ev });
        } catch (e) {
          return ok(id, { isError: true, content: [{ type: "text", text: JSON.stringify({ error: asReaError(e).toJSON() }) }] });
        }
      }
      default: return fail(id, -32601, `Method not found: ${method}`);
    }
  };
}

/** Newline-delimited JSON-RPC over stdio. stdout carries protocol only; diagnostics go to stderr. */
export async function serve({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const ctx = { retained: new Map(), env };
  const handle = createHandler(ctx);
  const write = (obj) => output.write(`${JSON.stringify(obj)}\n`);
  // Requests run one at a time, in arrival order: session state (retained Evidence) stays race-free.
  // Production REA adds bounded concurrency, cancellation and per-call deadlines on top of this.
  let chain = Promise.resolve();
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { write(fail(null, -32700, "Parse error")); continue; }
    chain = chain.then(async () => {
      try {
        const res = await handle(msg);
        if (res) write(res);
      } catch {
        // A provider or runtime failure must not poison later requests.
        if (msg.id !== undefined) write(fail(msg.id, -32603, "Internal error"));
      }
    });
  }
  await chain;
}
