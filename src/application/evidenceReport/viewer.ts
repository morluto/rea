export const reportViewer = String.raw`
"use strict";
{
  const get = id => document.getElementById(id);
  const data = get("bundle");
  const { records, unknowns } = JSON.parse(data.textContent);
  data.remove();
  const query = get("query"), status = get("status"), subject = get("subject");
  const list = get("list"), detail = get("detail");
  const byId = new Map(), incoming = new Map(), histories = new Map();
  const subjects = new Map(), subjectIndex = new Map();
  const pageSize = 25;
  let questions = false, matches, selected, offset, pending;

  function append(map, key, value) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  }
  for (const record of records) {
    byId.set(record.evidence_id, record);
    for (const id of new Set(record.evidence_links)) append(incoming, id, record.evidence_id);
    const key = JSON.stringify(record.subject);
    if (!subjects.has(key)) subjects.set(key, { id: String(subjects.size + 1), subject: record.subject, count: 0 });
    const entry = subjects.get(key);
    entry.count++;
    subjectIndex.set(record, entry.id);
  }
  for (const revision of unknowns) append(histories, revision.unknown_id, revision);
  const latest = Array.from(histories.values(), history => history.at(-1));
  get("count").textContent = latest.length;

  function element(tag, text, style) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (style) node.className = style;
    return node;
  }
  function action(label, handler, style) {
    const node = element("button", label, style);
    node.addEventListener("click", handler);
    return node;
  }
  function subjectName({ name, local_path, identity }) {
    return local_path || name || identity.url || identity.reason || identity.kind;
  }
  function field(label, value) {
    const row = element("div", undefined, "field");
    row.append(element("span", label), element("bdi", value));
    detail.append(row);
  }
  function disclosure(label, value, open = false) {
    const box = element("details");
    box.append(element("summary", label));
    function show() {
      if (box.open && !box.querySelector("pre")) {
        try {
          box.append(element("pre", JSON.stringify(value, null, 2)));
        } catch {
          box.append(element("p", "Too large or deeply nested to display. Inspect the original bundle."));
        }
      }
    }
    box.open = open;
    box.addEventListener("toggle", show);
    show();
    detail.append(box);
  }
  function links(label, ids) {
    if (!ids?.length) return;
    const group = element("section", undefined, "links");
    group.append(element("h3", label + " · " + ids.length));
    let index = 0;
    const more = action("Show more", reveal);
    function reveal() {
      more.remove();
      const end = Math.min(index + pageSize, ids.length);
      while (index < end) {
        const id = ids[index++];
        const record = byId.get(id);
        if (record) {
          const jump = action(record.operation, () => inspect(record, selected), "jump");
          jump.append(element("code", id));
          group.append(jump);
        } else group.append(element("code", "Missing from bundle · " + id));
      }
      if (index < ids.length) group.append(more);
    }
    reveal();
    detail.append(group);
  }
  function inspect(item, origin, focus = true) {
    detail.replaceChildren();
    if (origin) detail.append(action("← Return to selection", () => inspect(origin)));
    const record = item.evidence_id !== undefined;
    const heading = element("h2", record ? item.operation : item.question);
    detail.append(element("span", record ? item.confidence : item.status, "badge"), heading);
    if (record) {
      field("Subject " + subjectIndex.get(item), subjectName(item.subject));
      field("Provider", item.provider.name + " · " + item.provider.id +
        (item.provider.version === null ? "" : " · " + item.provider.version));
      field("Authority", item.authority);
      field("Evidence ID", item.evidence_id);
      if (item.limitations.length) disclosure("Limitations", item.limitations, true);
      disclosure("Subject identity", item.subject.identity);
      if (item.locations.length) disclosure("Locations", item.locations);
      disclosure("Normalized result", item.normalized_result, true);
      links("References →", Array.from(new Set(item.evidence_links)));
      links("Referenced by ←", incoming.get(item.evidence_id));
      disclosure("Complete record", item);
    } else {
      field("Domain", item.domain);
      field("Severity", item.severity);
      field("Latest revision", item.revision);
      field("Question ID", item.unknown_id);
      if (item.resolution) disclosure("Resolution", item.resolution, true);
      if (item.recommended_probes.length) disclosure("Suggested probes", item.recommended_probes, true);
      links("Supporting", item.supporting_evidence_ids);
      links("Contradicting", item.contradicting_evidence_ids);
      links("Resolution", item.resolution?.evidence_ids);
      links("Revision evidence", item.mutation_evidence_ids);
      disclosure("Revision history", histories.get(item.unknown_id));
    }
    if (focus) {
      detail.focus({ preventScroll: true });
      const top = detail.getBoundingClientRect().top;
      if (top < 0 || top > innerHeight / 2) detail.scrollIntoView();
    }
  }

  function showPage(start) {
    offset = start;
    list.replaceChildren();
    detail.replaceChildren();
    selected = matches[start];
    const end = Math.min(start + pageSize, matches.length);
    get("matches").textContent = selected ? (start + 1) + "–" + end + " of " + matches.length : "0 matches";
    get("previous").disabled = start === 0;
    get("next").disabled = end === matches.length;
    if (!selected) {
      detail.append(element("h2", "No matches"), element("p",
        (questions ? latest : records).length ? "Try another search or reset the filters." : "This view is empty."));
      return;
    }
    for (const item of matches.slice(start, end)) {
      const button = action(undefined, () => {
        selected = item;
        list.querySelector("[aria-current]")?.removeAttribute("aria-current");
        button.setAttribute("aria-current", "true");
        inspect(item);
      }, "row");
      if (item === selected) button.setAttribute("aria-current", "true");
      button.append(element("small", questions ? item.status + " · " + item.severity : item.confidence + " · " + item.provider.id),
        element("strong", questions ? item.question : item.operation),
        element("code", questions ? item.domain : subjectName(item.subject)));
      list.append(button);
    }
    list.scrollTop = 0;
    inspect(selected, undefined, false);
  }

  function contains(value, term) {
    const stack = [value];
    while (stack.length) {
      const part = stack.pop();
      if (part && typeof part === "object") {
        for (const key of Object.keys(part)) {
          if (key.toLowerCase().includes(term)) return true;
          stack.push(part[key]);
        }
      } else if (String(part).toLowerCase().includes(term)) return true;
    }
    return false;
  }
  function filter() {
    clearTimeout(pending);
    const term = query.value.toLowerCase();
    const items = questions ? latest : records;
    if (!status.value && !subject.value && !term) {
      matches = items;
      showPage(0);
      return;
    }
    const found = [];
    let index = 0;
    function search() {
      const start = performance.now();
      while (index < items.length) {
        const item = items[index++];
        if ((!status.value || status.value === (questions ? item.status : item.confidence)) &&
            (!subject.value || subject.value === subjectIndex.get(item)) &&
            (!term || contains(item, term))) found.push(item);
        if (index % 64 === 0 && performance.now() - start >= 12) {
          get("matches").textContent = "Searching…";
          pending = setTimeout(search, 0);
          return;
        }
      }
      matches = found;
      showPage(0);
    }
    search();
  }
  function view(showQuestions) {
    questions = showQuestions;
    get("records").setAttribute("aria-pressed", !questions);
    get("questions").setAttribute("aria-pressed", questions);
    query.value = "";
    query.placeholder = questions ? "Search latest revisions…" : "Search IDs, paths, results…";
    status.setAttribute("aria-label", questions ? "Status" : "Confidence");
    status.replaceChildren(new Option(questions ? "All statuses" : "All confidence levels", ""));
    const counts = new Map();
    for (const item of questions ? latest : records) {
      const key = questions ? item.status : item.confidence;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const [key, count] of counts) status.add(new Option(key + " (" + count + ")", key));
    subject.hidden = questions;
    subject.value = "";
    filter();
  }
  subject.add(new Option("All subjects", ""));
  for (const entry of subjects.values()) {
    subject.add(new Option(entry.id + " · " + subjectName(entry.subject) + " (" + entry.count + ")", entry.id));
  }
  get("records").onclick = () => view(false);
  get("questions").onclick = () => view(true);
  get("previous").onclick = () => showPage(offset - pageSize);
  get("next").onclick = () => showPage(offset + pageSize);
  get("reset").onclick = () => view(questions);
  query.oninput = () => {
    clearTimeout(pending);
    pending = setTimeout(filter, 150);
  };
  status.onchange = subject.onchange = filter;
  function theme(dark) {
    document.documentElement.classList.toggle("dark", dark);
    get("theme").setAttribute("aria-pressed", dark);
  }
  theme(matchMedia("(prefers-color-scheme: dark)").matches);
  get("theme").onclick = () => theme(!document.documentElement.classList.contains("dark"));
  view(false);
  get("explorer").hidden = false;
}
`;
