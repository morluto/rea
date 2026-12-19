async function initializeGitHubStars(t) {
  const link = document.querySelector(".nav-github");
  const count = link?.querySelector(".nav-github-count");
  if (count === null || count === undefined) return;
  const key = "rea-github-stars";
  const show = (stars) => {
    const formatted = new Intl.NumberFormat(
      document.documentElement.lang,
    ).format(stars);
    const label = t("REA on GitHub ({count})", { count: formatted });
    count.textContent = formatted;
    count.hidden = false;
    link.setAttribute("aria-label", label);
    link.setAttribute("title", label);
  };
  const valid = (stars) => Number.isSafeInteger(stars) && stars >= 0;
  let savedStars = null;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (valid(saved?.stars)) savedStars = saved;
  } catch {
    // Without storage the count appears once GitHub answers.
  }
  if (savedStars !== null) {
    show(savedStars.stars);
    if (valid(savedStars.time)) {
      const age = Date.now() - savedStars.time;
      if (age >= 0 && age < 3_600_000) return;
    }
  }

  try {
    const response = await fetch("https://api.github.com/repos/morluto/rea", {
      headers: { Accept: "application/vnd.github+json" },
      credentials: "omit",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return;
    const repository = await response.json();
    const stars = repository.stargazers_count;
    if (!valid(stars)) return;
    show(stars);
    try {
      localStorage.setItem(key, JSON.stringify({ stars, time: Date.now() }));
    } catch {
      // Private browsing can refuse storage; the count still shows.
    }
  } catch {
    // Keep the repository link usable when GitHub is unavailable.
  }
}

async function initializeWebsite() {
  let translate = (message, { count } = {}) =>
    message.replace("{count}", () => count);
  const t = (message, values) => translate(message, values);

  function initializeCopyButtons() {
    let revision = 0;
    document.querySelectorAll("[data-copy]").forEach((button) => {
      const label = button.textContent;
      // Each click restarts the label's lifetime; an earlier timer must not
      // reset the label of a later click.
      let restoreLabel;
      button.addEventListener("click", async () => {
        const target = document.getElementById(
          button.getAttribute("data-copy"),
        );
        if (target === null) return;

        const current = ++revision;
        const status = document.getElementById("copy-status");
        const content = target.textContent.trim();
        const text =
          target.closest(".terminal-prompt") === null
            ? content
            : content.replace(/\s+/g, " ");
        try {
          await navigator.clipboard.writeText(text);
          if (current !== revision) return;
          button.textContent = t("Copied");
          if (status !== null)
            status.textContent = t("Code copied to clipboard.");
        } catch {
          if (current !== revision) return;
          const range = document.createRange();
          range.selectNodeContents(target);
          const selection = window.getSelection();
          if (selection !== null) {
            selection.removeAllRanges();
            selection.addRange(range);
          }
          button.textContent = t("Selected");
          if (status !== null)
            status.textContent = t(
              "Code selected. Use your keyboard to copy it.",
            );
        }

        window.clearTimeout(restoreLabel);
        restoreLabel = window.setTimeout(() => {
          button.textContent = label;
        }, 2000);
      });
    });
  }

  initializeCopyButtons();
  const relabelSections = initializeSectionCopy(t);

  function initializeStepComparisons() {
    document
      .querySelectorAll("[data-step-comparison]")
      .forEach((comparison) => {
        const buttons = comparison.querySelectorAll("[data-select-step]");
        const selectStep = (button) => {
          const selected = button.getAttribute("data-select-step");
          buttons.forEach((candidate) => {
            candidate.setAttribute(
              "aria-pressed",
              String(candidate === button),
            );
          });
          comparison.querySelectorAll("[data-step]").forEach((fragment) => {
            fragment.classList.toggle(
              "is-active",
              fragment.getAttribute("data-step") === selected,
            );
          });
          comparison.querySelectorAll("[data-step-note]").forEach((note) => {
            note.hidden = note.getAttribute("data-step-note") !== selected;
          });
        };
        buttons.forEach((button) => {
          button.addEventListener("click", () => selectStep(button));
        });
        const initial = Array.from(buttons).find(
          (button) => button.getAttribute("aria-pressed") === "true",
        );
        if (initial) selectStep(initial);
      });
  }

  initializeStepComparisons();

  const isPlainClick = (event) =>
    !event.defaultPrevented &&
    (
      event.currentTarget.getAttribute("target") ??
      document.querySelector("base[target]")?.target
    )?.toLowerCase() !== "_blank" &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey;

  function initializeLinkedDetails() {
    const findTarget = (name) =>
      document.getElementById(name) ??
      Array.from(document.getElementsByName(name)).find(
        (element) => element instanceof HTMLAnchorElement,
      );

    const revealTarget = (fragment) => {
      const name = fragment.slice(1).split(":~:", 1)[0];
      if (!fragment.startsWith("#") || !name) return;
      let target = findTarget(name);
      if (!target) {
        try {
          target = findTarget(decodeURIComponent(name));
        } catch {
          return;
        }
      }
      let opened = false;
      for (let element = target; element; element = element.parentElement) {
        if (element instanceof HTMLDetailsElement && !element.open) {
          element.open = true;
          opened = true;
        }
      }
      if (opened) target.scrollIntoView({ block: "start" });
    };
    window.addEventListener("hashchange", () =>
      revealTarget(window.location.hash),
    );
    document.querySelectorAll('a[href^="#"]').forEach((link) => {
      link.addEventListener("click", (event) => {
        if (isPlainClick(event)) revealTarget(link.hash);
      });
    });
    revealTarget(window.location.hash);
  }

  initializeLinkedDetails();

  function initializeBackToTop() {
    const link = document.querySelector(".back-to-top");
    if (link === null) return;

    const updateVisibility = () => {
      link.hidden = window.scrollY < 400;
    };
    window.addEventListener("scroll", updateVisibility, { passive: true });
    updateVisibility();

    link.addEventListener("click", (event) => {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      const reduceMotion = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
      document
        .querySelector(".brand, .breadcrumb a")
        ?.focus({ preventScroll: true });
    });
  }

  initializeBackToTop();

  try {
    ({ t: translate } = await import("./i18n.js"));
    relabelSections?.();
  } catch (cause) {
    console.error("Website label translation failed", cause);
  }
  return initializeGitHubStars(t);
}

function initializeSectionCopy(t) {
  const data = document.getElementById("section-markdown");
  if (!data) return;
  const sections = JSON.parse(data.textContent);
  const labelUpdates = [];
  for (const [id, markdown] of Object.entries(sections)) {
    const heading = document.getElementById(id)?.querySelector(":scope > h2");
    if (!heading) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "section-copy";
    let reset;
    const updateLabel = () => {
      button.textContent =
        reset === undefined ? t("Copy section as Markdown") : t("Copied");
    };
    updateLabel();
    labelUpdates.push(updateLabel);
    button.setAttribute("aria-live", "polite");
    heading.after(button);

    let revision = 0;
    button.addEventListener("click", async () => {
      const current = ++revision;
      try {
        await navigator.clipboard.writeText(markdown);
        if (current !== revision) return;
        window.clearTimeout(reset);
        reset = window.setTimeout(() => {
          reset = undefined;
          updateLabel();
        }, 2000);
        updateLabel();
      } catch {
        if (current !== revision) return;
        window.clearTimeout(reset);
        reset = undefined;
        updateLabel();
        const field = document.createElement("textarea");
        field.className = "section-selection";
        field.readOnly = true;
        field.value = markdown;
        field.setAttribute("aria-label", t("Copy manually"));
        field.addEventListener("blur", () => field.remove());
        field.addEventListener("keydown", (event) => {
          if (event.key === "Escape") button.focus();
        });
        button.after(field);
        field.focus();
        field.select();
      }
    });
  }
  return () => labelUpdates.forEach((update) => update());
}

initializeWebsite().catch((cause) => {
  console.error("Website initialization failed", cause);
});
