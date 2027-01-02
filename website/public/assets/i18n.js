const messages = JSON.parse(
  document.getElementById("website-messages")?.textContent ?? "{}",
);

export function t(message, values = {}) {
  const translated = Object.hasOwn(messages, message)
    ? (messages[message] ?? message)
    : message;
  return translated.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (match, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

const LANGUAGE_CHOICE = "rea-language";

function dismissSuggestion() {
  const notice = document.querySelector(".language-suggestion");
  const focused = notice?.contains(document.activeElement);
  notice?.remove();
  return focused;
}

function rememberLanguage(code) {
  const focused = dismissSuggestion();
  try {
    localStorage.setItem(LANGUAGE_CHOICE, code);
  } catch {
    // Without storage the choice lasts for this page only.
  }
  return focused;
}

function followLanguage(link) {
  const updateDestination = () => {
    const target = new URL(link.href);
    target.hash = window.location.hash;
    if (
      document.getElementById("contributor-search") !== null &&
      target.origin === window.location.origin
    ) {
      const contributor = new URLSearchParams(window.location.search).get(
        "contributor",
      );
      if (contributor !== null)
        target.searchParams.set("contributor", contributor);
    }
    link.href = target.href;
  };
  link.addEventListener("contextmenu", (event) => {
    if (!event.defaultPrevented) updateDestination();
  });
  const choose = (event) => {
    if (event.defaultPrevented) return;
    updateDestination();
    if (rememberLanguage(link.dataset.language) && event.detail === 0)
      restorePickerFocus();
  };
  link.addEventListener("click", choose);
  link.addEventListener("auxclick", (event) => {
    if (event.button === 1) choose(event);
  });
}

document
  .querySelectorAll("details.language-picker a[data-language]")
  .forEach(followLanguage);

const picker = document.querySelector(".language-picker");
if (picker !== null) {
  document.addEventListener("click", (event) => {
    if (!picker.contains(event.target)) picker.open = false;
  });
  document.addEventListener("focusin", (event) => {
    if (picker.open && !picker.contains(event.target)) picker.open = false;
  });
  picker.addEventListener("keydown", (event) => {
    if (picker.open && !event.defaultPrevented && event.key === "Escape") {
      picker.open = false;
      picker.querySelector("summary").focus();
    }
  });
}

function matchLanguage(preference, editions) {
  let locale;
  try {
    locale = new Intl.Locale(preference);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
  const exact = editions.find(
    (edition) => edition.locale.baseName === locale.baseName,
  );
  if (exact !== undefined) return exact.link;
  const sameLanguage = editions.filter(
    (edition) => edition.locale.language === locale.language,
  );
  if (locale.language === "zh" && locale.script === undefined) {
    const preferredRegion = ["TW", "HK", "MO"].includes(locale.region)
      ? "TW"
      : "CN";
    return sameLanguage.find(
      (edition) => edition.locale.region === preferredRegion,
    )?.link;
  }
  if (locale.script !== undefined) {
    return sameLanguage.find(
      (edition) => edition.locale.maximize().script === locale.script,
    )?.link;
  }
  return sameLanguage[0]?.link;
}

function offerLanguage(link, current) {
  const notice = document.createElement("aside");
  notice.className = "language-suggestion";
  notice.lang = link.lang;
  notice.dir = link.dir;
  const offer = document.createElement("a");
  offer.href = link.href;
  offer.dataset.language = link.dataset.language;
  offer.textContent = link.dataset.offer ?? link.textContent;
  followLanguage(offer);
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "×";
  dismiss.setAttribute("aria-label", link.dataset.dismiss ?? "Dismiss");
  if (link.dataset.dismiss === undefined) dismiss.lang = "en";
  dismiss.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    rememberLanguage(current);
    if (event.detail === 0) restorePickerFocus();
  });
  notice.append(offer, dismiss);
  document.body.append(notice);
}

function suggestLanguage() {
  if (picker === null || typeof Intl.Locale !== "function") return;
  let storage;
  try {
    storage = localStorage;
    if (storage.getItem(LANGUAGE_CHOICE) !== null) return;
  } catch {
    return;
  }
  const links = [...picker.querySelectorAll("a[data-language]")];
  const current = links.find(
    (link) => link.getAttribute("aria-current") === "true",
  );
  if (current === undefined) return;
  const translated = new Set(
    [...document.querySelectorAll("link[hreflang]")]
      .filter((link) =>
        link.rel
          .toLowerCase()
          .split(/[ \t\n\f\r]+/)
          .includes("alternate"),
      )
      .map((link) => link.hreflang.toLowerCase()),
  );
  const editions = links
    .filter(
      (link) =>
        link === current || translated.has(link.dataset.language.toLowerCase()),
    )
    .map((link) => ({ link, locale: new Intl.Locale(link.dataset.language) }));
  for (const preference of navigator.languages ?? [navigator.language]) {
    const link = matchLanguage(preference, editions);
    if (link === undefined) continue;
    if (link === current) return;
    offerLanguage(link, current.dataset.language);
    window.addEventListener("pageshow", (event) => {
      if (!event.persisted) return;
      try {
        if (storage.getItem(LANGUAGE_CHOICE) === null) return;
      } catch {
        return;
      }
      if (dismissSuggestion()) restorePickerFocus();
    });
    window.addEventListener("storage", (event) => {
      if (
        event.storageArea === storage &&
        event.key === LANGUAGE_CHOICE &&
        event.newValue !== null &&
        dismissSuggestion()
      )
        restorePickerFocus();
    });
    return;
  }
}

function restorePickerFocus() {
  picker.querySelector("summary")?.focus({ preventScroll: true });
}

suggestLanguage();
