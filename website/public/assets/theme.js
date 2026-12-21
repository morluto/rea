(() => {
  const root = document.documentElement;
  const storageKey = "rea-theme";
  const parseChoice = (value) =>
    value === "light" || value === "dark" ? value : null;
  let choice = null;
  let storage = null;
  try {
    storage = window.localStorage;
    choice = parseChoice(storage.getItem(storageKey));
  } catch {
    // The switch still works when browser storage is unavailable.
  }

  const applyTheme = () => {
    const theme = choice ?? "dark";
    root.dataset.theme = theme;
    const metadata = document.querySelector('meta[name="theme-color" i]');
    if (metadata !== null) {
      metadata.content = theme === "dark" ? "#0b0e11" : "#ffffff";
    }
    window.dispatchEvent(new Event("website-theme-change"));
  };

  applyTheme();
  let savedChoice = choice;
  const syncTheme = () => {
    if (storage === null) return;
    let next;
    try {
      next = parseChoice(storage.getItem(storageKey));
    } catch {
      return;
    }
    if (next === savedChoice) return;
    savedChoice = next;
    choice = next;
    applyTheme();
  };
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) syncTheme();
  });
  window.addEventListener("storage", (event) => {
    if (
      storage !== null &&
      event.storageArea === storage &&
      (event.key === storageKey || event.key === null)
    )
      syncTheme();
  });

  const initializeToggle = async (button) => {
    let t = (message) => message;
    const updateLabel = () => {
      const label =
        root.dataset.theme === "dark"
          ? t("Switch to light mode")
          : t("Switch to dark mode");
      button.setAttribute("aria-label", label);
      button.title = label;
    };
    window.addEventListener("website-theme-change", updateLabel);
    button.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      choice = root.dataset.theme === "dark" ? "light" : "dark";
      try {
        storage?.setItem(storageKey, choice);
        savedChoice = choice;
      } catch {
        // Retain the choice for this page even if it cannot be saved.
      }
      applyTheme();
    });
    updateLabel();
    try {
      const { t: translate } = await import("./i18n.js");
      t = translate;
      updateLabel();
    } catch (cause) {
      console.error("Theme label translation failed", cause);
    }
  };
  const setupToggle = () => {
    const button = document.querySelector("[data-theme-toggle]");
    if (button === null) return;
    initializeToggle(button).catch((cause) => {
      button.hidden = true;
      console.error("Theme toggle initialization failed", cause);
    });
  };
  if (
    document.readyState === "interactive" ||
    document.readyState === "complete"
  )
    setupToggle();
  else document.addEventListener("DOMContentLoaded", setupToggle);
})();
