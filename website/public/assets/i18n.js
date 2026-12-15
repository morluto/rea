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

// Match one browser preference to an edition: the exact tag first, then the
// same base language without crossing an explicitly requested script.
// Chinese also infers a script from the preference's region.
function matchLanguage(preference, codes) {
  const tag = preference.toLowerCase();
  const exact = codes.find((code) => code.toLowerCase() === tag);
  if (exact !== undefined) return exact;
  const base = tag.split("-")[0];
  const sameBase = codes.filter(
    (code) => code.toLowerCase().split("-")[0] === base,
  );
  if (base === "zh") {
    const preferred = /^zh-(hant|tw|hk|mo)\b/.test(tag) ? "zh-TW" : "zh-CN";
    return sameBase.find((code) => code === preferred);
  }
  const script = /^[a-z]+-([a-z]{4})(?:-|$)/.exec(tag)?.[1];
  if (script !== undefined) {
    return sameBase.find(
      (code) =>
        new Intl.Locale(code).maximize().script?.toLowerCase() === script,
    );
  }
  return sameBase[0];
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
  const editions = links.filter(
    (link) => link === current || translated.has(link.dataset.language),
  );
  const codes = editions.map((link) => link.dataset.language);
  for (const preference of navigator.languages ?? [navigator.language]) {
    const code = matchLanguage(preference, codes);
    if (code === undefined) continue;
    if (code !== current.dataset.language)
      offerLanguage(editions[codes.indexOf(code)], current.dataset.language);
    return;
  }
}

suggestLanguage();
