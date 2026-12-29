function initializeGuideSearch() {
  const index = document.querySelector('meta[name="guide-search" i]');
  const breadcrumb = document.querySelector(".page-heading .breadcrumb");
  if (!index || !breadcrumb) return;

  const url = new URL(index.content, document.baseURI);
  const search = document.createElement("search");
  search.className = "guide-search";
  const input = document.createElement("input");
  input.type = "search";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const results = document.createElement("ul");
  search.append(input, status, results);
  breadcrumb.after(search);

  let t = englishLabel;
  let statusLabel = () => "";
  const updateLabels = () => {
    input.placeholder = t("Search guides");
    input.setAttribute("aria-label", input.placeholder);
    status.textContent = statusLabel();
  };
  const setStatus = (label) => {
    statusLabel = label;
    status.textContent = label();
  };
  updateLabels();

  const locale = () => document.documentElement.lang || undefined;
  const normalize = (text) => {
    const normalized = (
      /^fa(?:-|$)/i.test(locale()) ? persianSearchText(text) : text
    )
      .normalize("NFC")
      .replaceAll(/[أإآٱ]/gu, "ا")
      .replaceAll(/[\u064b-\u0652]/gu, "")
      .replaceAll(/[‘’]/g, "'")
      .replaceAll(/«\s?|\s?»|[“”„「」]/gu, '"')
      .toLocaleLowerCase(locale());
    if (/^el(?:-|$)/i.test(locale()))
      return normalized
        .normalize("NFD")
        .replaceAll(/[\u0300-\u036f]/gu, "")
        .replaceAll("ς", "σ");
    return /^ru(?:-|$)/i.test(locale())
      ? normalized.replaceAll("ё", "е")
      : foldLatinAccents(normalized, locale());
  };
  let revision = 0;
  let query = "";
  let request;
  const labels = new Map();
  let labelLocale;
  async function loadGuides() {
    const response = await fetch(url);
    if (!response.ok) throw new Error(response.statusText);
    return response.json();
  }

  function clearResults() {
    revision++;
    results.replaceChildren();
    status.className = "";
    setStatus(() => "");
  }

  async function update() {
    clearResults();
    query = input.value.trim();
    if (!query) return;
    const current = revision;
    try {
      request ??= loadGuides();
      const guides = await request;
      if (current !== revision) return;
      const language = locale();
      if (language !== labelLocale) {
        labels.clear();
        labelLocale = language;
      }
      const matches = searchGuides(guides, query, normalize, labels, language);
      const count = matches.length;
      if (count) {
        const items = matches.map(({ label, path }) => {
          const link = document.createElement("a");
          link.href = new URL(path, url);
          link.textContent = label;
          const item = document.createElement("li");
          item.append(link);
          return item;
        });
        results.append(...items);
        status.className = "sr-only";
        setStatus(() =>
          t("Results ({count})", {
            count: count.toLocaleString(locale()),
          }),
        );
      } else {
        setStatus(() => t("No matching guides"));
      }
    } catch {
      labels.clear();
      request = undefined;
      if (current === revision) {
        clearResults();
        setStatus(() => t("Guide search unavailable"));
        query = undefined;
      }
    }
  }

  input.addEventListener("input", update);
  search.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.key !== "Escape") return;
    event.preventDefault();
    if (event.isComposing) return;
    query = "";
    input.value = "";
    clearResults();
    input.focus();
  });
  import("./i18n.js").then(
    ({ t: translate }) => {
      t = translate;
      updateLabels();
    },
    (cause) => console.error("Guide search translation failed", cause),
  );
  document.defaultView?.addEventListener("pageshow", () => {
    if (input.value.trim() !== query) void update();
  });
}

initializeGuideSearch();

function foldGuideCharacters(text) {
  return text
    .replaceAll(/[\uFF01-\uFF5E\uFF61-\uFF9F]+/gu, (run) =>
      run.normalize("NFKC"),
    )
    .replaceAll("\u0d4d\u200c", "\u0d4d")
    .replaceAll(/\s?[?؟]/gu, "?")
    .replaceAll(/[٠-٩۰-۹০-৯]/gu, (digit) =>
      String("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹০১২৩৪৫৬৭৮৯".indexOf(digit) % 10),
    );
}

function searchGuides(guides, query, normalize, labels, language) {
  const foldedQuery = foldGuideCharacters(query).replaceAll(/\s+/gu, " ");
  const terms = foldedQuery.split(" ").map(normalize).filter(Boolean);
  if (!terms.length) return [];
  const compact = /^zh(?:-|$)/i.test(language)
    ? (text) =>
        text.replaceAll(/(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu, "")
    : (text) => text;
  const phrase = compact(normalize(foldedQuery));
  const variantsFor = (text) => {
    let variants = labels.get(text);
    if (!variants) {
      const folded = foldGuideCharacters(text);
      const localized = compact(normalize(folded));
      variants = [localized];
      if (localized.includes("ı")) {
        const tools = folded.replaceAll(
          /(?<![\p{L}\p{N}])[A-Z]{2,}(?![\p{L}\p{N}])/gu,
          (acronym) => acronym.toLowerCase(),
        );
        if (tools !== folded) variants.push(normalize(tools));
      }
      labels.set(text, variants);
    }
    return variants;
  };
  const matches = (text) => {
    const variants = variantsFor(text);
    return terms.every((term) =>
      variants.some((label) => label.includes(term)),
    );
  };
  const exact = [];
  const prefixes = [];
  const other = [];
  const add = (text, label, path) => {
    const variants = variantsFor(text);
    const result = { label, path };
    if (variants.includes(phrase)) exact.push(result);
    else if (variants.some((value) => value.startsWith(phrase)))
      prefixes.push(result);
    else other.push(result);
  };
  for (const { title, path, sections } of guides) {
    const titleMatches = matches(title);
    if (titleMatches) add(title, title, path);
    for (const [heading, id] of sections) {
      const label = heading + " · " + title;
      if (matches(titleMatches ? heading : label))
        add(heading, label, path + "#" + id);
    }
  }
  return exact.concat(prefixes, other);
}

function englishLabel(message, { count } = {}) {
  return message.replace("{count}", () => count);
}

function persianSearchText(text) {
  const joined = text.replaceAll("\u200c", "");
  return joined.replaceAll("ي", "ی").replaceAll("ك", "ک");
}

function foldLatinAccents(text, locale) {
  if (/^de(?:-|$)/i.test(locale))
    return text
      .replaceAll("ä", "ae")
      .replaceAll("ö", "oe")
      .replaceAll("ü", "ue");
  const accents = /^fr(?:-|$)/i.test(locale)
    ? /[àâäçéèêëîïôöùûüÿ]/gu
    : /^es(?:-|$)/i.test(locale)
      ? /[áéíóú]/gu
      : /^pt(?:-|$)/i.test(locale)
        ? /[áàâãçéêíóôõú]/gu
        : null;
  return accents
    ? text.replaceAll(accents, (letter) => letter.normalize("NFD")[0])
    : text;
}
