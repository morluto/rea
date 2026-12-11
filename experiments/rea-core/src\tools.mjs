import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { compareArtifacts } from "./compare.mjs";
import { makeEvidence, requireVerified, verifyEvidence } from "./evidence.mjs";
import { ReaError } from "./errors.mjs";
import { inspectArtifact } from "./providers/artifact.mjs";
import { analyzeJavaScriptApplication } from "./providers/javascript.mjs";
import { inspectWebPage } from "./providers/web.mjs";
import { BASES, resolveAuthorization } from "./scope.mjs";
import { traceApplicationFeature } from "./trace.mjs";
import { projectView } from "./views.mjs";

const basis = { type: "string", enum: [...BASES], description: "Lawful basis for this analysis (or set REA_BASIS)." };
const source = { type: "object", description: 'One of {"kind":"retained-evidence","evidence_id"}, {"kind":"evidence-file","path","evidence_id?"}, {"kind":"inline","evidence"}.' };
const NO_TARGET = { basis: "n/a", attested_by: "none", note: "Operates on retained evidence only." };

/** Resolve an Evidence reference and verify its digest. */
export async function resolveSource(src, ctx) {
  if (!src || typeof src !== "object") throw new ReaError("invalid_request", "source must be an object.", "See the tool's inputSchema.");
  if (src.kind === "retained-evidence") {
    const ev = ctx.retained.get(src.evidence_id);
    if (!ev) throw new ReaError("evidence_integrity_mismatch", `Retained evidence not found: ${src.evidence_id}`, "Re-run the producing tool in this session, or pass an evidence-file.");
    return ev;
  }
  if (src.kind === "inline") return requireVerified(src.evidence, "inline evidence");
  if (src.kind === "evidence-file") {
    if (typeof src.path !== "string" || !path.isAbsolute(src.path)) throw new ReaError("invalid_request", "evidence-file path must be absolute.", "Pass an absolute path.");
    let doc;
    try { doc = JSON.parse(await readFile(src.path, "utf8")); }
    catch (e) { throw new ReaError("invalid_input", `Cannot read evidence file: ${e.message}`, "Supply a valid evidence or bundle JSON file."); }
    const list = Array.isArray(doc?.evidence) ? doc.evidence : [doc];
    const pick = src.evidence_id ? list.find((e) => e?.evidence_id === src.evidence_id) : list.length === 1 ? list[0] : undefined;
    if (!pick) throw new ReaError("invalid_request", "File holds several records: name one with evidence_id.", `Available: ${list.map((e) => e?.evidence_id).join(", ")}`);
    return requireVerified(pick, "evidence file record");
  }
  throw new ReaError("invalid_request", `Unknown source kind: ${JSON.stringify(src.kind)}`, "Use retained-evidence, evidence-file or inline.");
}

export const TOOLS = [
  {
    name: "analyze_javascript_application", cli: "analyze-javascript-application", positional: ["path"],
    description: "Static analysis of an extracted JavaScript/Electron app directory or .asar: modules, imports, Electron IPC/bridge/security boundaries, native add-ons, source maps. Returns Evidence with coverage and unknowns.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, basis }, required: ["path"] },
    run: (a, c) => analyzeJavaScriptApplication(a.path, resolveAuthorization({ basis: a.basis, env: c.env })),
  },
  {
    name: "inspect_artifact", cli: "inspect-artifact", positional: ["path"],
    description: "Identify a file by magic bytes (ELF, PE, Mach-O, WASM, SQLite, ASAR, ZIP, Godot PCK, UnityFS, GGUF…), hash it, and sample strings.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, basis }, required: ["path"] },
    run: (a, c) => inspectArtifact(a.path, resolveAuthorization({ basis: a.basis, env: c.env })),
  },
  {
    name: "inspect_web_page", cli: "inspect-web-page", positional: ["target"],
    description: "Static web inspection: scripts, forms, handlers, same-origin script fetch and endpoint extraction.",
    inputSchema: { type: "object", properties: { target: { type: "string" }, basis }, required: ["target"] },
    run: (a, c) => inspectWebPage(a.target, resolveAuthorization({ basis: a.basis, env: c.env }), c.webOptions),
  },
  {
    name: "trace_application_feature", cli: "trace-application-feature", positional: ["path"],
    description: "Locate a feature in a JavaScript/Electron app by terms; returns ranked files with matched lines, imports and IPC boundaries.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, terms: { type: "array", items: { type: "string" } }, basis }, required: ["path", "terms"] },
    run: (a, c) => traceApplicationFeature(a.path, a.terms, resolveAuthorization({ basis: a.basis, env: c.env })),
  },
  {
    name: "inspect_analysis_view", cli: "inspect-analysis-view", positional: ["request"],
    description: "Project retained Evidence to a summary or a bounded page of one collection. Keeps tokens small; full Evidence stays retained.",
    inputSchema: { type: "object", properties: { source, view: { type: "object" } }, required: ["source"] },
    run: async (a, c) => { const p = await resolveSource(a.source, c); return projectView(p, a.view, p.authorization); },
  },
  {
    name: "compare_artifacts", cli: "compare-artifacts", positional: ["left", "right"],
    description: "Compare two Evidence records from the same operation. Equality is concluded only when both sides have complete coverage.",
    inputSchema: { type: "object", properties: { left: source, right: source }, required: ["left", "right"] },
    run: async (a, c) => { const l = await resolveSource(a.left, c); const r = await resolveSource(a.right, c); return compareArtifacts(l, r, l.authorization); },
  },
  {
    name: "get_evidence_bundle", cli: null,
    description: "Return every Evidence record retained in this session.",
    inputSchema: { type: "object", properties: {} },
    run: async (_a, c) => {
      const evidence = [...c.retained.values()];
      return makeEvidence({ operation: "get_evidence_bundle", subject: { session: true }, provider: "rea-core/session", authority: "observed", confidence: "high", authorization: NO_TARGET, result: { evidence }, coverage: { status: "complete", examined: evidence.length, total: evidence.length } });
    },
  },
  {
    name: "export_evidence_bundle", cli: null,
    description: "Write all retained Evidence to a new bundle file (never overwrites).",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    run: async (a, c) => {
      if (!path.isAbsolute(a.path)) throw new ReaError("invalid_request", "path must be absolute.", "Pass an absolute output path.");
      const evidence = [...c.retained.values()];
      const body = JSON.stringify({ schema: "rea-core/bundle/v1", evidence });
      try { await writeFile(a.path, body, { flag: "wx" }); }
      catch (e) { throw new ReaError(e.code === "EEXIST" ? "output_exists" : "output_unwritable", `Cannot write ${a.path}: ${e.code ?? e.message}`, "Choose a new path in a writable directory; existing files are preserved."); }
      return makeEvidence({ operation: "export_evidence_bundle", subject: { path: a.path }, provider: "rea-core/session", authority: "observed", confidence: "high", authorization: NO_TARGET, result: { path: a.path, records: evidence.length, bytes: Buffer.byteLength(body) }, coverage: { status: "complete", examined: evidence.length, total: evidence.length } });
    },
  },
];

const typeOk = (spec, v) =>
  spec.type === "array" ? Array.isArray(v) && (!spec.items || v.every((x) => typeof x === spec.items.type))
  : spec.type === "object" ? v !== null && typeof v === "object" && !Array.isArray(v)
  : typeof v === spec.type;

export function validate(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return ["arguments must be an object"];
  const issues = [];
  for (const k of schema.required ?? []) if (args[k] === undefined) issues.push(`${k}: required`);
  for (const [k, spec] of Object.entries(schema.properties ?? {})) {
    if (args[k] === undefined) continue;
    if (!typeOk(spec, args[k])) issues.push(`${k}: expected ${spec.type}`);
    else if (spec.enum && !spec.enum.includes(args[k])) issues.push(`${k}: must be one of ${spec.enum.join("|")}`);
  }
  return issues;
}

/** The one application entry point shared by the CLI and the MCP server. */
export async function invoke(name, args, ctx) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new ReaError("unknown_tool", `Unknown tool: ${name}`, "Call tools/list for the advertised operations.");
  const issues = validate(tool.inputSchema, args ?? {});
  if (issues.length) throw new ReaError("invalid_request", `Invalid arguments: ${issues.join("; ")}`, "Re-read the tool's inputSchema and correct the listed fields; do not repeat the unchanged call.");
  const ev = await tool.run(args ?? {}, ctx);
  if (!verifyEvidence(ev)) throw new ReaError("internal_error", "Tool produced Evidence that fails its own digest.", "Report this defect.");
  ctx.retained.set(ev.evidence_id, ev);
  return ev;
}
