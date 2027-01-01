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
      const matches = guideMatcher(query, normalize, labels, language);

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

const guideDigits =
  "٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹०१२३४५६७८९০১২৩৪৫৬৭৮৯൦൧൨൩൪൫൬൭൮൯๐๑๒๓๔๕๖๗๘๙";
const guideDigitPattern = new RegExp(`[${guideDigits}]`, "gu");

initializeGuideSearch();

function foldGuideCharacters(text) {
  return text
    .replaceAll(/[\uFF01-\uFF5E\uFF61-\uFF9F]+/gu, (run) =>
      run.normalize("NFKC"),
    )
    .replaceAll("\u0d4d\u200c", "\u0d4d")
    .replaceAll(/\s?[?؟]/gu, "?")
    .replaceAll(guideDigitPattern, (digit) =>
      String(guideDigits.indexOf(digit) % 10),
    );
}

function guideMatcher(query, normalize, labels, language) {
  const terms = foldGuideCharacters(query).split(/\s+/).map(normalize);
  if (terms.every((term) => !term)) return () => false;
  const chinese = /^zh(?:-|$)/i.test(language);
  return (text) => {
    let variants = labels.get(text);
    if (!variants) {
      const folded = foldGuideCharacters(text);
      let localized = normalize(folded);
      if (chinese)
        localized = localized.replaceAll(
          /(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu,
          "",
        );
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
    return terms.every((term) =>
      variants.some((label) => label.includes(term)),
    );
  };
}

function englishLabel(message, { count } = {}) {
  return message.replace("{count}", () => count);
}

function persianSearchText(text) {
  const joined = text.replaceAll("\u200c", "");
  return joined.replaceAll("ي", "ی").replaceAll("ك", "ک");
}

function foldLatinAccents(text, locale) {
  const accents = /^fr(?:-|$)/i.test(locale)
    ? /[àâäçéèêëîïôöùûüÿ]/gu
    : /^es(?:-|$)/i.test(locale)
      ? /[áéíóú]/gu
      : /^pt(?:-|$)/i.test(locale)
        ? /[áàâãçéêíóôõú]/gu
        : /^pl(?:-|$)/i.test(locale)
          ? /[ąćęłńóśźż]/gu
          : null;
  return accents
    ? text.replaceAll(accents, (letter) =>
        letter === "ł" ? "l" : letter.normalize("NFD")[0],
      )
    : text;
}
