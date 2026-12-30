import { createHash } from "node:crypto";

import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import {
  bufferedJsonParts,
  canonicalJsonParts,
} from "../../domain/jsonSerialization.js";
import { reportStyles } from "./styles.js";
import { reportViewer } from "./viewer.js";

const hashSource = (text: string) =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

export function* evidenceReportHtml(bundle: EvidenceBundle): Generator<string> {
  yield `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src ${hashSource(reportViewer)}; style-src ${hashSource(reportStyles)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Evidence report · REA</title>
<style>${reportStyles}</style>
</head>
<body>
<header>
  <strong><svg aria-hidden="true" width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 9 14 3 26 9 14 15Z M2 14 14 20 26 14 M2 19 14 25 26 19"/></svg> REA</strong>
  <span>Offline report</span>
  <button id="theme" aria-pressed="false">Dark mode</button>
</header>
<main>
  <h1>Evidence report</h1>
  <p id="summary">Contains original data, including any sensitive values. Review before sharing.</p>
  <noscript>Enable JavaScript to explore this report. No connection is needed.</noscript>
  <section id="explorer" hidden>
    <nav aria-label="Report views">
      <button id="records">Records <b>${bundle.records.length}</b></button>
      <button id="questions">Questions <b id="count"></b></button>
    </nav>
    <div class="filters">
      <input type="search" id="query" aria-label="Search" placeholder="Search IDs, paths, results…">
      <select id="status" aria-label="Confidence"></select>
      <select id="subject" aria-label="Subject"></select>
      <button id="reset">Reset</button>
    </div>
    <div class="workspace">
      <section aria-label="Results" class="panel">
        <div class="pages">
          <span id="matches" role="status"></span>
          <button id="previous" aria-label="Previous page">←</button>
          <button id="next" aria-label="Next page">→</button>
        </div>
        <div id="list"></div>
      </section>
      <article id="detail" class="panel" tabindex="-1" aria-label="Details"></article>
    </div>
  </section>
  <footer>REA · Evidence format ${bundle.evidence_format} · ${bundle.unknowns.length} question revisions</footer>
</main>
<script type="application/json" id="bundle">`;
  for (const part of bufferedJsonParts(canonicalJsonParts(bundle)))
    yield part.replaceAll("<", "\\u003c");
  yield `</script>
<script>${reportViewer}</script>
</body>
</html>
`;
}
