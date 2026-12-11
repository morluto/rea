import path from "node:path";
import { makeEvidence, sha256 } from "../evidence.mjs";
import { LIMITS, openTree } from "../vfs.mjs";

const SOURCE = /\.(?:[cm]?js|jsx)$/i;
const RESOLVE_SUFFIXES = ["", ".js", ".mjs", ".cjs", "/index.js"];

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (pos) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
}

const PATTERNS = {
  esm: /\b(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?(['"])([^'"\n]+)\1/g,
  cjs: /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  dynamic: /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  nonLiteral: /\b(require|import)\s*\(\s*(?=[^'"\s])/g,
  ipc: /\b(ipcMain|ipcRenderer)\s*\.\s*(handle|handleOnce|on|once|invoke|send|sendSync|sendToHost)\s*\(\s*(['"])([^'"\n]+)\3/g,
  bridge: /\bcontextBridge\s*\.\s*exposeInMainWorld\s*\(\s*(['"])([^'"\n]+)\1/g,
  webPreference: /\b(nodeIntegration|nodeIntegrationInWorker|contextIsolation|sandbox|webSecurity|enableRemoteModule)\s*:\s*(true|false)\b/g,
  preload: /\bpreload\s*:/g,
  window: /\bnew\s+BrowserWindow\s*\(/g,
  protocol: /\bprotocol\s*\.\s*(registerSchemesAsPrivileged|handle|registerFileProtocol|registerHttpProtocol|registerStringProtocol)\s*\(/g,
  openExternal: /\bshell\s*\.\s*openExternal\s*\(/g,
  sourceMap: /\/\/[#@]\s*sourceMappingURL=(\S+)/g,
};
const RISKY = new Set(["nodeIntegration:true", "nodeIntegrationInWorker:true", "contextIsolation:false", "sandbox:false", "webSecurity:false", "enableRemoteModule:true"]);

function* matches(re, text) {
  const r = new RegExp(re.source, re.flags);
  let m;
  while ((m = r.exec(text)) !== null) { yield m; if (m[0].length === 0) r.lastIndex++; }
}

export function scanSource(rel, text) {
  const at = lineIndex(text);
  const imports = [], unknownImports = [], boundaries = [], sourceMaps = [];
  for (const m of matches(PATTERNS.esm, text)) imports.push({ specifier: m[2], kind: "esm", line: at(m.index) });
  for (const m of matches(PATTERNS.cjs, text)) imports.push({ specifier: m[2], kind: "cjs", line: at(m.index) });
  for (const m of matches(PATTERNS.dynamic, text)) imports.push({ specifier: m[2], kind: "dynamic", line: at(m.index) });
  for (const m of matches(PATTERNS.nonLiteral, text)) unknownImports.push({ file: rel, line: at(m.index), form: m[1], reason: "non-literal-specifier" });
  for (const m of matches(PATTERNS.ipc, text))
    boundaries.push({ kind: "ipc", side: m[1] === "ipcMain" ? "main" : "renderer", method: m[2], channel: m[4], file: rel, line: at(m.index) });
  for (const m of matches(PATTERNS.bridge, text)) boundaries.push({ kind: "context-bridge", name: m[2], file: rel, line: at(m.index) });
  for (const m of matches(PATTERNS.webPreference, text)) {
    const key = `${m[1]}:${m[2]}`;
    boundaries.push({ kind: "web-preference", name: m[1], value: m[2] === "true", risky: RISKY.has(key), file: rel, line: at(m.index) });
  }
  for (const m of matches(PATTERNS.preload, text)) boundaries.push({ kind: "preload-declaration", file: rel, line: at(m.index) });
  for (const m of matches(PATTERNS.window, text)) boundaries.push({ kind: "browser-window", file: rel, line: at(m.index) });
  for (const m of matches(PATTERNS.protocol, text)) boundaries.push({ kind: "protocol", method: m[1], file: rel, line: at(m.index) });
  for (const m of matches(PATTERNS.openExternal, text)) boundaries.push({ kind: "shell-open-external", file: rel, line: at(m.index) });
  for (const m of matches(PATTERNS.sourceMap, text)) sourceMaps.push({ file: rel, line: at(m.index), url: m[1].slice(0, 120) });
  return { imports, unknownImports, boundaries, sourceMaps };
}

function resolveRelative(fromRel, spec, known) {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const s of RESOLVE_SUFFIXES) if (known.has(base + s)) return base + s;
  return null;
}

/** Scan an opened tree. Shared by analyze_javascript_application and trace_application_feature. */
export async function scanApplication(tree) {
  const sourceEntries = tree.entries.filter((e) => SOURCE.test(e.path));
  const known = new Set(tree.entries.map((e) => e.path));
  const modules = [], boundaries = [], unknowns = [], sourceMaps = [], skipped = [...tree.skipped];
  for (const e of sourceEntries) {
    if (e.size > LIMITS.maxFileBytes) { skipped.push({ path: e.path, reason: "file-too-large" }); continue; }
    const buf = await tree.read(e.path);
    const text = buf.toString("utf8");
    const s = scanSource(e.path, text);
    for (const i of s.imports) i.resolved = resolveRelative(e.path, i.specifier, known);
    modules.push({ path: e.path, size: e.size, sha256: sha256(buf), imports: s.imports });
    boundaries.push(...s.boundaries); unknowns.push(...s.unknownImports); sourceMaps.push(...s.sourceMaps);
  }
  let pkg = null;
  if (known.has("package.json")) {
    try {
      const p = JSON.parse((await tree.read("package.json")).toString("utf8"));
      pkg = { name: p.name ?? null, version: p.version ?? null, main: p.main ?? null, dependencies: Object.keys(p.dependencies ?? {}).sort() };
    } catch { unknowns.push({ file: "package.json", reason: "invalid-json" }); }
  } else unknowns.push({ file: "package.json", reason: "absent" });
  const nativeAddons = tree.entries.filter((e) => e.path.endsWith(".node")).map((e) => e.path);
  const external = new Set(), counts = {};
  let unresolved = 0;
  for (const m of modules) for (const i of m.imports) {
    if (i.specifier.startsWith(".")) { if (!i.resolved) unresolved++; }
    else external.add(i.specifier.startsWith("node:") ? i.specifier : i.specifier.startsWith("@") ? i.specifier.split("/").slice(0, 2).join("/") : i.specifier.split("/")[0]);
  }
  for (const b of boundaries) counts[b.kind] = (counts[b.kind] ?? 0) + 1;
  const result = {
    package: pkg, modules, electron_boundaries: boundaries, native_addons: nativeAddons, source_maps: sourceMaps,
    summary: { modules: modules.length, external_packages: [...external].sort(), unresolved_relative_imports: unresolved, boundary_counts: counts },
  };
  return { result, unknowns, skipped, truncated: tree.truncated, total: sourceEntries.length, examined: modules.length };
}

export async function analyzeJavaScriptApplication(target, authorization) {
  const tree = await openTree(target);
  const { result, unknowns, skipped, truncated, total, examined } = await scanApplication(tree);
  const complete = skipped.length === 0 && !truncated;
  return makeEvidence({
    operation: "analyze_javascript_application",
    subject: { path: tree.root, kind: tree.kind },
    provider: "rea-core/javascript-regex", authority: "derived", confidence: "medium", authorization,
    result,
    limitations: [
      "Regex scan, not an AST: obfuscated or minified code can defeat patterns (replace with @babel/parser in production).",
      "Static only: no code executed; runtime-computed module names and channels are listed as unknowns.",
      ...(truncated ? [`Inventory truncated at ${LIMITS.maxFiles} files.`] : []),
    ],
    unknowns,
    coverage: { status: complete ? "complete" : "partial", examined, total, skipped },
  });
}
