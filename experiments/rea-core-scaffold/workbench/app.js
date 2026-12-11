const prefix = window.location.pathname.replace(/\/$/, "");
const $ = (selector) => document.querySelector(selector);
const form = $("#analysisForm");
const targetInput = $("#target");
const basisInput = $("#basis");
let currentRunId = null;
let currentRecord = null;
let collections = [];
let selectedCollection = "";
let page = 0;
const pageSize = 40;

async function request(route, options = {}) {
  const response = await fetch(`${prefix}${route}`, { cache: "no-store", ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${response.status}).`);
  }
  return response;
}

function detectType(value) {
  const target = value.trim();
  if (!target) return "Type: waiting for target";
  if (/^https?:\/\//i.test(target)) return "Type: web page";
  if (/\.asar$/i.test(target)) return "Type: Electron ASAR";
  if (/\.(wasm|exe|dll|so|dylib|elf|bin|gguf|sqlite|db)$/i.test(target)) return "Type: binary artifact";
  return "Type: app or game folder";
}

targetInput.addEventListener("input", () => { $("#detectedType").textContent = detectType(targetInput.value); });

function appendLog(message) {
  const log = $("#progressLog");
  log.textContent = `${log.textContent}${message}\n`.slice(-12000);
  log.scrollTop = log.scrollHeight;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const target = targetInput.value.trim();
  const basis = basisInput.value;
  if (!basis) { basisInput.focus(); return; }
  if (!target) { targetInput.focus(); return; }
  $("#resultPanel").classList.add("hidden");
  $("#progressPanel").classList.remove("hidden");
  $("#progressTitle").textContent = "Starting analysis...";
  $("#progressPanel .progress-fill").style.width = "8%";
  $("#progressLog").textContent = "";
  $("#runButton").disabled = true;
  $("#cancelButton").disabled = false;
  currentRunId = null;
  try {
    const response = await request("/api/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target, basis }) });
    currentRunId = response.headers.get("x-rea-run-id");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let split;
      while ((split = pending.indexOf("\n\n")) >= 0) {
        const frame = pending.slice(0, split); pending = pending.slice(split + 2);
        consumeEvent(frame);
      }
    }
  } catch (error) {
    $("#progressTitle").textContent = "Analysis failed";
    appendLog(error.message);
  } finally {
    $("#runButton").disabled = false;
    $("#cancelButton").disabled = true;
    currentRunId = null;
    refreshHistory();
  }
});

function consumeEvent(frame) {
  const type = frame.match(/^event: (.+)$/m)?.[1];
  const raw = frame.match(/^data: (.+)$/m)?.[1];
  if (!type || !raw) return;
  const data = JSON.parse(raw);
  if (type === "progress") {
    $("#progressTitle").textContent = data.message || `Reading ${data.channel || "analysis"} output...`;
    $("#progressPanel .progress-fill").style.width = data.message?.startsWith("Receiving Evidence") ? "72%" : "35%";
    if (data.text) appendLog(data.text.replace(/\n/g, " "));
  }
  if (type === "done") {
    currentRecord = data;
    $("#progressPanel .progress-fill").style.width = data.status === "complete" ? "100%" : "0%";
    if (data.status === "complete") {
      $("#progressTitle").textContent = "Analysis complete";
      renderEvidence(data.evidence, data.target);
    } else {
      $("#progressTitle").textContent = data.status === "error" ? "Analysis did not complete" : "Analysis cancelled";
      appendLog(data.error || "The process ended without a result.");
    }
  }
}

$("#cancelButton").addEventListener("click", async () => {
  if (!currentRunId) return;
  $("#cancelButton").disabled = true;
  try { await request(`/api/cancel/${encodeURIComponent(currentRunId)}`, { method: "POST" }); appendLog("Cancellation requested."); }
  catch (error) { appendLog(error.message); }
});

function card(label, value) {
  const el = document.createElement("div"); el.className = "panel summary-card";
  const name = document.createElement("label"); name.textContent = label;
  const text = document.createElement("strong"); text.textContent = value ?? "Unknown";
  el.append(name, text); return el;
}

function asArray(value) { return Array.isArray(value) ? value : []; }
function buildCollections(result) {
  const found = [];
  for (const [key, value] of Object.entries(result ?? {})) {
    if (Array.isArray(value) && value.length) found.push([key, value]);
  }
  const modules = found.find(([key]) => key === "modules");
  if (modules) {
    const imports = modules[1].flatMap((module) => asArray(module.imports).map((item) => ({ file: module.path, ...item })));
    if (imports.length) found.splice(found.indexOf(modules) + 1, 0, ["imports", imports]);
  }
  const boundaries = found.find(([key]) => key === "electron_boundaries");
  if (boundaries) {
    const ipc = boundaries[1].filter((item) => item.kind === "ipc");
    if (ipc.length) found.push(["ipc_channels", ipc]);
  }
  return found;
}

function renderEvidence(evidence, target = "") {
  if (!evidence) return;
  $("#resultPanel").classList.remove("hidden");
  $("#resultTitle").textContent = evidence.operation?.replaceAll("_", " ") || "Evidence";
  const host = $("#summaryCards"); host.replaceChildren();
  const subject = evidence.subject ?? {};
  const values = [
    ["Target", subject.target ?? subject.path ?? target],
    ["Provider", evidence.provider], ["Authority", evidence.authority], ["Confidence", evidence.confidence],
  ];
  for (const [name, value] of values) host.append(card(name, String(value ?? "Unknown")));
  const coverage = evidence.coverage ?? {};
  const status = coverage.status ?? "unknown";
  $("#coverageLabel").textContent = status;
  const examined = Number(coverage.examined ?? 0), total = Number(coverage.total ?? 0);
  $("#coverageCount").textContent = total ? `${examined} of ${total} examined` : "Counts unavailable";
  $("#coverageNote").textContent = coverage.skipped?.length ? `${coverage.skipped.length} item(s) skipped.` : "Coverage describes the provider's stated inspection scope.";
  $("#coverageBar").style.width = status === "complete" ? "100%" : total ? `${Math.min(100, Math.round(examined / total * 100))}%` : "24%";
  renderList("#limitations", evidence.limitations ?? [], "No limitations recorded.");
  renderList("#unknowns", evidence.unknowns ?? [], "No unknowns recorded.");
  $("#evidenceId").textContent = `${evidence.evidence_id || "Evidence ID unavailable"} · basis: ${evidence.authorization?.basis || "n/a"} · digest: ${evidence.digest || "unavailable"}`;
  collections = buildCollections(evidence.normalized_result);
  selectedCollection = collections[0]?.[0] ?? "";
  page = 0;
  renderTabs(); renderTable();
  $("#rowDetail").textContent = "Select a row to inspect its full recorded values.";
  $("#resultPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderList(selector, values, emptyText) {
  const el = $(selector); el.replaceChildren();
  if (!values.length) { const li = document.createElement("li"); li.textContent = emptyText; el.append(li); return; }
  for (const item of values) { const li = document.createElement("li"); li.textContent = typeof item === "string" ? item : JSON.stringify(item); el.append(li); }
}

function renderTabs() {
  const tabs = $("#collectionTabs"); tabs.replaceChildren();
  for (const [name] of collections) {
    const button = document.createElement("button"); button.className = `tab${name === selectedCollection ? " active" : ""}`;
    button.textContent = name.replaceAll("_", " "); button.addEventListener("click", () => { selectedCollection = name; page = 0; $("#searchRows").value = ""; renderTabs(); renderTable(); }); tabs.append(button);
  }
}

function renderTable() {
  const selected = collections.find(([name]) => name === selectedCollection);
  const head = $("#tableHead"), body = $("#tableBody"); head.replaceChildren(); body.replaceChildren();
  if (!selected) { $("#emptyRows").classList.remove("hidden"); $("#pageLabel").textContent = "No table collections in this Evidence record."; return; }
  const query = $("#searchRows").value.trim().toLowerCase();
  const rows = selected[1].filter((row) => JSON.stringify(row).toLowerCase().includes(query));
  const start = page * pageSize, shown = rows.slice(start, start + pageSize);
  const columns = [...new Set(shown.flatMap((row) => row && typeof row === "object" ? Object.keys(row) : ["value"]))].slice(0, 6);
  const tr = document.createElement("tr");
  for (const column of columns) { const th = document.createElement("th"); th.textContent = column.replaceAll("_", " "); tr.append(th); }
  head.append(tr);
  for (const row of shown) {
    const line = document.createElement("tr");
    for (const column of columns) { const td = document.createElement("td"); const value = row && typeof row === "object" ? row[column] : row; td.textContent = value == null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value); line.append(td); }
    line.addEventListener("click", () => { $("#rowDetail").textContent = JSON.stringify(row, null, 2); }); body.append(line);
  }
  $("#emptyRows").classList.toggle("hidden", shown.length > 0);
  $("#pageLabel").textContent = `${rows.length ? start + 1 : 0}–${Math.min(start + pageSize, rows.length)} of ${rows.length} rows`;
  $("#previousPage").disabled = page === 0;
  $("#nextPage").disabled = start + pageSize >= rows.length;
}

$("#searchRows").addEventListener("input", () => { page = 0; renderTable(); });
$("#previousPage").addEventListener("click", () => { if (page > 0) { page--; renderTable(); } });
$("#nextPage").addEventListener("click", () => { page++; renderTable(); });

$("#exportEvidence").addEventListener("click", () => {
  const evidence = currentRecord?.evidence;
  if (!evidence) return;
  const bundle = { schema: "rea-core/bundle/v1", evidence: [evidence] };
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" }));
  const a = document.createElement("a"); a.href = url; a.download = `rea-${evidence.evidence_id || "evidence"}.json`; a.click(); URL.revokeObjectURL(url);
});
$("#copyPrompt").addEventListener("click", async () => {
  const evidence = currentRecord?.evidence;
  if (!evidence) return;
  const prompt = `Explain this authorized software analysis using only supported findings. Cite Evidence ID ${evidence.evidence_id}; distinguish observations, derivations, inferences, and unknowns. Do not treat the result as complete beyond its stated coverage. Target: ${evidence.subject?.path || evidence.subject?.target || "see Evidence"}.`;
  try { await navigator.clipboard.writeText(prompt); $("#copyPrompt").textContent = "Copied"; setTimeout(() => { $("#copyPrompt").textContent = "Copy agent prompt"; }, 1600); }
  catch { $("#rowDetail").textContent = prompt; }
});

async function refreshHistory() {
  try {
    const data = await (await request("/api/history")).json();
    const host = $("#history"); host.replaceChildren();
    if (!data.runs.length) { const p = document.createElement("p"); p.className = "muted small"; p.textContent = "No saved runs yet."; host.append(p); return; }
    for (const item of data.runs) {
      const button = document.createElement("button"); button.className = "history-item"; button.textContent = item.target;
      const small = document.createElement("small"); small.textContent = `${item.status} · ${new Date(item.created_at).toLocaleString()}`; button.append(small);
      button.addEventListener("click", () => openHistory(item.id)); host.append(button);
    }
  } catch (error) { const host = $("#history"); host.textContent = error.message; }
}

async function openHistory(id) {
  try {
    const record = await (await request(`/api/history/${encodeURIComponent(id)}`)).json();
    currentRecord = record;
    if (record.evidence) renderEvidence(record.evidence, record.target);
    else { $("#progressPanel").classList.remove("hidden"); $("#progressTitle").textContent = record.error || record.status; }
  } catch (error) { appendLog(error.message); }
}
$("#refreshHistory").addEventListener("click", refreshHistory);
$("#newRun").addEventListener("click", () => { $("#resultPanel").classList.add("hidden"); targetInput.focus(); });
refreshHistory();
