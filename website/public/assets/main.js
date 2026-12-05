// Put the saved star count in place before anything waits on the network,
// and return the saved record so the later refresh can reuse it.
function showSavedGitHubStars() {
  try {
    const count = document.querySelector(".nav-github .nav-github-count");
    const saved = JSON.parse(
      localStorage.getItem("rea-github-stars") ?? "null",
    );
    if (
      count === null ||
      !Number.isSafeInteger(saved?.stars) ||
      saved.stars < 0
    )
      return null;
    count.textContent = new Intl.NumberFormat(
      document.documentElement.lang,
    ).format(saved.stars);
    count.hidden = false;
    return saved;
  } catch {
    // Without storage the count appears once GitHub answers.
    return null;
  }
}

// Show the last known count at once so the navigation does not shift on
// every page, and ask GitHub again at most once an hour.
async function initializeGitHubStars(t, savedStars) {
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
  // The saved count is already on screen; refresh it once an hour.
  if (savedStars !== null) show(savedStars.stars);
  if (savedStars !== null && Date.now() - savedStars.time < 3_600_000) return;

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
  const savedStars = showSavedGitHubStars();
  const { t } = await import("./i18n.js");

  function initializeCopyButtons() {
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

        const status = document.getElementById("copy-status");
        const content = target.textContent.trim();
        const text =
          target.closest(".terminal-prompt") === null
            ? content
            : content.replace(/\s+/g, " ");
        try {
          await navigator.clipboard.writeText(text);
          button.textContent = t("Copied");
          if (status !== null)
            status.textContent = t("Code copied to clipboard.");
        } catch {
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

  function initializeLinkedDetails() {
    const revealTarget = (fragment) => {
      if (!fragment.startsWith("#")) return;
      let id;
      try {
        id = decodeURIComponent(fragment.slice(1));
      } catch {
        return;
      }
      const target = document.getElementById(id);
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
      link.addEventListener("click", () =>
        revealTarget(link.getAttribute("href")),
      );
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

  return initializeGitHubStars(t, savedStars);
}

initializeWebsite().catch((cause) => {
  console.error("Website initialization failed", cause);
});
