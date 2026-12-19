const { t } = await import("./i18n.js").catch(englishFallback);

function initializeGuideSearch() {
  const index = document.querySelector('meta[name="guide-search"]');
  const breadcrumb = document.querySelector(".page-heading .breadcrumb");
  if (!index || !breadcrumb) return;

  const url = new URL(index.content, document.baseURI);
  const search = document.createElement("search");
  search.className = "guide-search";
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = t("Search guides");
  input.setAttribute("aria-label", input.placeholder);
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const results = document.createElement("ul");
  search.append(input, status, results);
  breadcrumb.after(search);

  const normalize = (text) =>
    text.normalize("NFC").toLocaleLowerCase(document.documentElement.lang);
  let revision = 0;
  let request;
  async function loadGuides() {
    const response = await fetch(url);
    if (!response.ok) throw new Error(response.statusText);
    return response.json();
  }

  function clearResults() {
    revision++;
    results.replaceChildren();
    status.className = "";
    status.textContent = "";
  }

  async function update() {
    clearResults();
    const query = input.value.trim();
    if (!query) return;

    const current = revision;
    try {
      request ??= loadGuides();
      const guides = await request;
      if (current !== revision) return;
      const matches = guideMatcher(query, normalize);

      for (const guide of guides) {
        const add = (label, fragment = "") => {
          const link = document.createElement("a");
          link.href = new URL(guide.path + fragment, url);
          link.textContent = label;
          const item = document.createElement("li");
          item.append(link);
          results.append(item);
        };
        const titleMatches = matches(guide.title);
        if (titleMatches) add(guide.title);
        for (const [heading, id] of guide.sections) {
          const label = heading + " · " + guide.title;
          if (matches(label) && (!titleMatches || matches(heading)))
            add(label, "#" + id);
        }
      }
      const count = results.childElementCount;
      if (count) {
        status.className = "sr-only";
        status.textContent = t("Results ({count})", {
          count: count.toLocaleString(document.documentElement.lang),
        });
      } else {
        status.textContent = t("No matching guides");
      }
    } catch {
      request = undefined;
      if (current === revision)
        status.textContent = t("Guide search unavailable");
    }
  }

  input.addEventListener("input", update);
  search.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (event.isComposing) return;
    input.value = "";
    clearResults();
    input.focus();
  });
}

initializeGuideSearch();

function guideMatcher(query, normalize) {
  const terms = query.split(/\s+/).map((term) => ({
    localized: normalize(term),
    ascii: /^[A-Za-z]+$/.test(term) ? term.toLowerCase() : undefined,
  }));
  return (text) => {
    const localized = normalize(text);
    const toolAcronyms =
      text.match(/(?<![\p{L}\p{N}])[A-Z]{2,}(?![\p{L}\p{N}])/gu) ?? [];
    return terms.every(
      (term) =>
        localized.includes(term.localized) ||
        (term.ascii !== undefined &&
          toolAcronyms.some((acronym) =>
            acronym.toLowerCase().includes(term.ascii),
          )),
    );
  };
}

function englishFallback(cause) {
  console.error("Guide search translation failed", cause);
  return {
    t: (message, { count } = {}) => message.replace("{count}", () => count),
  };
}
