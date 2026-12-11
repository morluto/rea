import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeEvidence, sha256 } from "../evidence.mjs";
import { ReaError } from "../errors.mjs";

const MAX_BYTES = 5 * 1024 * 1024;
const attr = (tag, name) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(1).find((v) => v !== undefined) ?? null;
const ENDPOINTS = [
  { kind: "fetch", re: /\bfetch\s*\(\s*(['"`])([^'"`\n]+)\1/g, url: 2 },
  { kind: "xhr", re: /\.open\s*\(\s*(['"])(GET|POST|PUT|DELETE|PATCH)\1\s*,\s*(['"`])([^'"`\n]+)\3/g, url: 4, method: 2 },
  { kind: "axios", re: /\baxios\s*\.\s*(get|post|put|delete|patch)\s*\(\s*(['"`])([^'"`\n]+)\2/g, url: 3, method: 1 },
  { kind: "websocket", re: /\bnew\s+WebSocket\s*\(\s*(['"`])([^'"`\n]+)\1/g, url: 2 },
];

export function findEndpoints(text, source) {
  const out = [];
  for (const { kind, re, url, method } of ENDPOINTS) {
    const r = new RegExp(re.source, re.flags);
    let m;
    while ((m = r.exec(text)) !== null) out.push({ kind, method: method ? m[method].toUpperCase() : null, url: m[url], source, templated: m[url].includes("${") });
  }
  return out;
}

async function load(url, base, { fetchImpl, timeoutMs }) {
  if (url.protocol === "file:") {
    const full = fileURLToPath(url);
    const dir = path.dirname(fileURLToPath(base));
    if (full !== fileURLToPath(base) && !full.startsWith(dir + path.sep)) throw new ReaError("invalid_request", `Local resource escapes the page directory: ${full}`, "Only same-directory resources are read.");
    return (await readFile(full)).subarray(0, MAX_BYTES);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ReaError("invalid_request", `Unsupported protocol: ${url.protocol}`, "Use http(s) or a local file.");
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!res.ok) throw new ReaError("fetch_failed", `HTTP ${res.status} for ${url}`, "Check the URL and your access rights.");
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.subarray(0, MAX_BYTES);
}

export async function inspectWebPage(target, authorization, { fetchImpl = fetch, maxScripts = 20, timeoutMs = 10000 } = {}) {
  if (typeof target !== "string" || !target) throw new ReaError("invalid_request", "target must be a URL or file path.", "Pass http(s)://… or an HTML file path.");
  const base = /^https?:\/\//i.test(target) ? new URL(target) : pathToFileURL(path.resolve(target));
  const html = (await load(base, base, { fetchImpl, timeoutMs }).catch((e) => { throw e instanceof ReaError ? e : new ReaError("fetch_failed", String(e.message), "Check connectivity and the target."); })).toString("utf8");
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1].trim() ?? null;
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map((m) => ({
    src: attr(m[1], "src"), type: attr(m[1], "type"), integrity: attr(m[1], "integrity"), inline_bytes: m[2].length, _inline: m[2],
  }));
  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map((m) => ({
    action: attr(m[1], "action"), method: (attr(m[1], "method") ?? "get").toUpperCase(),
    fields: [...m[2].matchAll(/<(?:input|select|textarea)\b([^>]*)>/gi)].map((f) => ({ name: attr(f[1], "name"), type: attr(f[1], "type") ?? "text" })),
  }));
  const links = [...html.matchAll(/<link\b([^>]*)>/gi)].map((m) => ({ rel: attr(m[1], "rel"), href: attr(m[1], "href") }));
  const handlers = {};
  for (const m of html.matchAll(/\son([a-z]+)\s*=\s*["']/gi)) handlers[m[1].toLowerCase()] = (handlers[m[1].toLowerCase()] ?? 0) + 1;

  const endpoints = [], fetched = [], skipped = [];
  for (const s of scripts) if (s._inline.trim()) endpoints.push(...findEndpoints(s._inline, "inline"));
  const external = scripts.filter((s) => s.src);
  for (const s of external.slice(0, maxScripts)) {
    const url = new URL(s.src, base);
    if (url.origin !== base.origin) { skipped.push({ url: url.href, reason: "cross-origin-not-fetched" }); continue; }
    try {
      const buf = await load(url, base, { fetchImpl, timeoutMs });
      fetched.push({ url: url.href, bytes: buf.length, sha256: sha256(buf) });
      endpoints.push(...findEndpoints(buf.toString("utf8"), url.href));
    } catch (e) { skipped.push({ url: url.href, reason: e.code ?? "fetch_failed" }); }
  }
  for (const s of external.slice(maxScripts)) skipped.push({ url: s.src, reason: "script-limit" });
  const complete = skipped.length === 0;
  return makeEvidence({
    operation: "inspect_web_page",
    subject: { target: base.href, html_sha256: sha256(html), html_bytes: Buffer.byteLength(html) },
    provider: "rea-core/web-static", authority: "observed", confidence: "medium", authorization,
    result: {
      title, scripts: scripts.map(({ _inline, ...rest }) => rest), forms, links, inline_event_handlers: handlers,
      fetched_scripts: fetched, endpoints,
    },
    limitations: [
      "Static HTML + same-origin script fetch only; client-rendered DOM, runtime-built URLs and authenticated flows are not observed (use a Playwright capture provider).",
      "Regex extraction; endpoints built at runtime appear as templated or are absent.",
    ],
    unknowns: skipped.map((s) => ({ reason: s.reason, url: s.url })),
    coverage: { status: complete ? "complete" : "partial", examined: fetched.length, total: external.length, skipped },
  });
}
