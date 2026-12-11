import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { sha256, canonical } from "./evidence.mjs";
import { asReaError, ReaError } from "./errors.mjs";
import { NAME, VERSION } from "./meta.mjs";
import { serve } from "./mcp/server.mjs";
import { TOOLS, invoke } from "./tools.mjs";

const OPTIONS = {
  basis: { type: "string" }, terms: { type: "string" },
  timings: { type: "boolean" }, version: { type: "boolean" }, help: { type: "boolean" },
};
const MAX_STDIN = 8 * 1024 * 1024;

async function readStdin(stdin) {
  const chunks = []; let n = 0;
  for await (const c of stdin) { n += c.length; if (n > MAX_STDIN) throw new ReaError("resource_constraint", "stdin request exceeds 8 MiB.", "Put the request in a file."); chunks.push(c); }
  return Buffer.concat(chunks).toString("utf8");
}

const usage = () =>
  [`${NAME} ${VERSION}`, "", "Commands:", ...TOOLS.filter((t) => t.cli).map((t) => `  ${t.cli}`), "  mcp        serve MCP over stdio", "  doctor     self-check", "",
   "Global flags: --basis <owned|licensed|authorized-research|interoperability|preservation|education-sample>  --timings  --version"].join("\n");

export function doctor(env = process.env) {
  const [maj, min, pat] = process.versions.node.split(".").map(Number);
  const nodeOk = maj > 22 || (maj === 22 && (min > 23 || (min === 23 && pat >= 4)));
  const checks = {
    node: { version: process.versions.node, required: ">=22.23.4", ok: nodeOk },
    digest: { ok: sha256("abc") === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
    canonical_json: { ok: canonical({ b: 1, a: [2, { d: 1, c: undefined }] }) === '{"a":[2,{"d":1}],"b":1}' },
    tools: { count: TOOLS.length, ok: TOOLS.length > 0 },
    basis_env: { set: Boolean(env.REA_BASIS) },
  };
  return { name: NAME, version: VERSION, ok: Object.values(checks).every((c) => c.ok ?? true), checks };
}

function toArgs(tool, positionals, values, stdinText) {
  const args = {};
  if (values.basis) args.basis = values.basis;
  switch (tool.name) {
    case "inspect_analysis_view": return JSON.parse(stdinText ?? "{}");
    case "compare_artifacts": {
      if (positionals.length !== 2) throw new ReaError("invalid_request", "compare-artifacts needs two evidence files.", "rea compare-artifacts left.json right.json");
      const src = (p) => ({ kind: "evidence-file", path: path.resolve(p) });
      return { left: src(positionals[0]), right: src(positionals[1]) };
    }
    case "trace_application_feature":
      args.terms = (values.terms ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      args.path = positionals[0];
      return args;
    default:
      tool.positional.forEach((k, i) => { if (positionals[i] !== undefined) args[k] = positionals[i]; });
      return args;
  }
}

/** Entry point. Returns the process exit status. */
export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin, env: process.env }) {
  const started = performance.now();
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch (e) { io.stderr.write(`${e.message}\n${usage()}\n`); return 2; }
  const { values, positionals } = parsed;
  if (values.version) { io.stdout.write(`${VERSION}\n`); return 0; }
  const [command, ...rest] = positionals;
  if (!command || values.help) { io.stdout.write(`${usage()}\n`); return command || values.help ? 0 : 2; }
  try {
    if (command === "mcp") { await serve({ input: io.stdin, output: io.stdout, env: io.env }); return 0; }
    if (command === "doctor") { const d = doctor(io.env); io.stdout.write(`${JSON.stringify(d)}\n`); return d.ok ? 0 : 1; }
    const tool = TOOLS.find((t) => t.cli === command);
    if (!tool) { io.stderr.write(`Unknown command: ${command}\n${usage()}\n`); return 2; }
    let stdinText;
    if (tool.name === "inspect_analysis_view") {
      if (rest.length !== 1) throw new ReaError("invalid_request", "inspect-analysis-view needs one request file, or - for stdin.", 'Example: {"source":{"kind":"evidence-file","path":"/abs/ev.json"},"view":{"kind":"summary"}}');
      stdinText = rest[0] === "-" ? await readStdin(io.stdin) : await readFile(rest[0], "utf8");
    }
    const ctx = { retained: new Map(), env: io.env };
    const ev = await invoke(tool.name, toArgs(tool, rest, values, stdinText), ctx);
    io.stdout.write(`${JSON.stringify(ev)}\n`);
    return 0;
  } catch (e) {
    io.stderr.write(`${JSON.stringify({ error: asReaError(e).toJSON() })}\n`);
    return 1;
  } finally {
    if (values.timings) io.stderr.write(`${JSON.stringify({ rea_timings: { version: 1, command_ms: Math.round(performance.now() - started) } })}\n`);
  }
}
