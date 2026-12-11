import { makeEvidence } from "./evidence.mjs";
import { ReaError } from "./errors.mjs";
import { scanApplication } from "./providers/javascript.mjs";
import { openTree } from "./vfs.mjs";

const MAX_FILES = 40, MAX_LINES_PER_FILE = 5;

/** Find where a feature lives: files whose lines mention the terms, plus their imports and IPC boundaries. */
export async function traceApplicationFeature(target, terms, authorization) {
  const wanted = [...new Set((terms ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) throw new ReaError("invalid_request", "terms must contain at least one non-empty string.", 'Example: terms ["search","index"].');
  const tree = await openTree(target);
  const scan = await scanApplication(tree);
  const hits = [];
  for (const m of scan.result.modules) {
    const lines = (await tree.read(m.path)).toString("utf8").split("\n");
    const matched = [], distinct = new Set();
    lines.forEach((text, i) => {
      const low = text.toLowerCase();
      const found = wanted.filter((t) => low.includes(t));
      if (found.length) { found.forEach((t) => distinct.add(t)); if (matched.length < MAX_LINES_PER_FILE) matched.push({ line: i + 1, terms: found, text: text.trim().slice(0, 200) }); }
    });
    if (distinct.size === 0) continue;
    const total = lines.filter((l) => wanted.some((t) => l.toLowerCase().includes(t))).length;
    hits.push({
      path: m.path, score: total + 2 * distinct.size, matched_terms: [...distinct].sort(), matched_lines: matched,
      imports: m.imports.map((i) => i.resolved ?? i.specifier),
      boundaries: scan.result.electron_boundaries.filter((b) => b.file === m.path).map((b) => ({ kind: b.kind, channel: b.channel ?? b.name ?? null, line: b.line })),
    });
  }
  hits.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
  const shown = hits.slice(0, MAX_FILES);
  return makeEvidence({
    operation: "trace_application_feature",
    subject: { path: tree.root, terms: wanted },
    provider: "rea-core/feature-trace", authority: "derived", confidence: "low", authorization,
    result: { rank_basis: "matched-line count + 2 × distinct terms (heuristic)", files: shown },
    limitations: [
      "Textual match only: a feature implemented under different names will be missed; ranking is a heuristic, not proof of relevance.",
      ...(hits.length > shown.length ? [`${hits.length - shown.length} further matching files omitted (limit ${MAX_FILES}).`] : []),
    ],
    unknowns: scan.unknowns,
    coverage: { status: scan.skipped.length || scan.truncated ? "partial" : "complete", examined: scan.examined, total: scan.total, skipped: scan.skipped },
  });
}
