const messages = JSON.parse(
  document.getElementById("website-messages")?.textContent ?? "{}",
);

export function t(message, values = {}) {
  const translated = messages[message] ?? message;
  return translated.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (match, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

// A language chosen in the selector, accepted from the offer or declined by
// dismissing it is the reader's choice; the offer never appears again.
const LANGUAGE_CHOICE = "rea-language";

function rememberLanguage(code) {
  document.querySelector(".language-suggestion")?.remove();
  try {
    localStorage.setItem(LANGUAGE_CHOICE, code);
  } catch {
    // Without storage the choice lasts for this page only.
  }
}

function followLanguage(link) {
  const choose = () => {
    const target = new URL(link.href);
    target.hash = window.location.hash;
    link.href = target.href;
    rememberLanguage(link.dataset.language);
  };
  link.addEventListener("click", choose);
  // A middle click opens the edition in a new tab without a click event.
  link.addEventListener("auxclick", (event) => {
    if (event.button === 1) choose();
  });
}

document.querySelectorAll("[data-language]").forEach(followLanguage);

const picker = document.querySelector(".language-picker");
if (picker !== null) {
  document.addEventListener("click", (event) => {
    if (!picker.contains(event.target)) picker.open = false;
  });
  picker.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      picker.open = false;
      picker.querySelector("summary").focus();
    }
  });
}

// Match an exact locale first, then the same language and requested script.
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
  if (locale.language === "zh") {
    // An explicit script wins; otherwise TW, HK and MO imply Traditional.
    const traditional =
      locale.script === "Hant" ||
      (locale.script === undefined &&
        ["TW", "HK", "MO"].includes(locale.region));
    const preferredRegion = traditional ? "TW" : "CN";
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
  dismiss.addEventListener("click", () => {
    rememberLanguage(current);
    notice.remove();
  });
  notice.append(offer, dismiss);
  document.body.append(notice);
}

// Offer the edition that matches the browser's languages when it differs from
// this page. Only editions with a complete translation of this page qualify.
function suggestLanguage() {
  if (picker === null) return;
  try {
    if (localStorage.getItem(LANGUAGE_CHOICE) !== null) return;
  } catch {
    return; // A choice that cannot be remembered would be offered on every page.
  }
  const links = [...picker.querySelectorAll("a[data-language]")];
  const current = links.find(
    (link) => link.getAttribute("aria-current") === "true",
  );
  if (current === undefined) return;
  const translated = new Set(
    [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map(
      (link) => link.hreflang,
    ),
  );
  const editions = links
    .filter((link) => link === current || translated.has(link.dataset.language))
    .map((link) => ({ link, locale: new Intl.Locale(link.dataset.language) }));
  for (const preference of navigator.languages ?? [navigator.language]) {
    const link = matchLanguage(preference, editions);
    if (link === undefined) continue;
    if (link !== current) offerLanguage(link, current.dataset.language);
    return;
  }
}

suggestLanguage();
