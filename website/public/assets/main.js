async function initializeGitHubStars(t, pendingLabels) {
  const link = document.querySelector(".nav-github");
  const count = link?.querySelector(".nav-github-count");
  if (count === null || count === undefined) return;
  const key = "rea-github-stars";
  const show = (stars) => {
    const formatted = new Intl.NumberFormat(
      document.documentElement.lang || undefined,
    ).format(stars);
    count.textContent = formatted;
    count.hidden = false;
    const renderLabel = () => {
      const label = t("REA on GitHub ({count})", { count: formatted });
      link.setAttribute("aria-label", label);
      link.setAttribute("title", label);
    };
    renderLabel();
    pendingLabels.set(link, renderLabel);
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

  let timeout;
  try {
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), 5000);
    const response = await fetch("https://api.github.com/repos/morluto/rea", {
      headers: { Accept: "application/vnd.github+json" },
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok) return;
    const { stargazers_count: stars } = await response.json();
    if (!valid(stars)) return;
    show(stars);
    localStorage.setItem(key, JSON.stringify({ stars, time: Date.now() }));
  } catch {
    return;
  } finally {
    clearTimeout(timeout);
  }
}

async function initializeWebsite() {
  let translate = (message, { count } = {}) =>
    message.replace("{count}", () => count);
  const t = (message, values) => translate(message, values);
  let pendingLabels = new Map();
  function setCopyLabel(element, getText, property = "textContent") {
    const render = () => {
      element[property] = getText();
    };
    render();
    pendingLabels?.set(element, render);
    return () => pendingLabels?.delete(element);
  }

  function selectionState() {
    const selection = window.getSelection();
    return [
      selection?.rangeCount,
      selection?.anchorNode,
      selection?.anchorOffset,
      selection?.focusNode,
      selection?.focusOffset,
    ];
  }

  let copyRevision = 0;
  function beginCopy() {
    const current = ++copyRevision;
    const focus = document.activeElement;
    const selection = selectionState();
    const isCurrent = () => current === copyRevision;
    return {
      isCurrent,
      canSelect: () =>
        isCurrent() &&
        document.activeElement === focus &&
        selectionState().every((value, index) => value === selection[index]),
    };
  }

  function initializeCopyButtons() {
    distinguishCopyCommands();
    document.querySelectorAll("[data-copy]").forEach((button) => {
      const label = button.textContent;
      // Each click restarts the label's lifetime; an earlier timer must not
      // reset the label of a later click.
      let restoreLabel;
      button.addEventListener("click", async (event) => {
        if (event.defaultPrevented) return;
        const target = document.getElementById(
          button.getAttribute("data-copy"),
        );
        if (target === null) return;

        const { isCurrent, canSelect } = beginCopy();
        const status = document.getElementById("copy-status");
        const content = target.textContent.trim();
        const text =
          target.closest(".terminal-prompt") === null
            ? content
            : content.replace(/\s+/g, " ");
        try {
          await navigator.clipboard.writeText(text);
          if (!isCurrent()) return;
          setCopyLabel(button, () => t("Copied"));
          if (status !== null)
            setCopyLabel(status, () => t("Code copied to clipboard."));
        } catch {
          if (!canSelect()) return;
          const range = document.createRange();
          range.selectNodeContents(target);
          const selection = window.getSelection();
          if (selection !== null) {
            selection.removeAllRanges();
            selection.addRange(range);
          }
          setCopyLabel(button, () => t("Selected"));
          if (status !== null)
            setCopyLabel(status, () =>
              t("Code selected. Use your keyboard to copy it."),
            );
        }

        window.clearTimeout(restoreLabel);
        restoreLabel = window.setTimeout(() => {
          setCopyLabel(button, () => label);
        }, 2000);
      });
    });
  }

  initializeCopyButtons();
  initializeSectionCopy(t, beginCopy, setCopyLabel);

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
          button.addEventListener("click", (event) => {
            if (!event.defaultPrevented) selectStep(button);
          });
        });
        const initial = Array.from(buttons).find(
          (button) => button.getAttribute("aria-pressed") === "true",
        );
        if (initial) selectStep(initial);
      });
  }

  initializeStepComparisons();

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
    document.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      const link = event.target.closest("a[href]");
      if (
        link instanceof HTMLAnchorElement &&
        isPlainFragmentClick(event, link)
      )
        revealTarget(link.hash);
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
      if (!isPlainFragmentClick(event)) return;
      event.preventDefault();
      if (window.location.hash) {
        const page = new URL(window.location.href);
        page.hash = "";
        window.history.replaceState(window.history.state, "", page);
      }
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
  const stars = initializeGitHubStars(t, pendingLabels);

  try {
    ({ t: translate } = await import("./i18n.js"));
    for (const render of pendingLabels.values()) render();
  } catch (cause) {
    console.error("Website label translation failed", cause);
  } finally {
    pendingLabels = undefined;
  }
  return stars;
}

function isPlainFragmentClick(event, link = event.currentTarget) {
  const target =
    link.getAttribute("target") ||
    document.querySelector("base[target]")?.target;
  return (
    !link.hasAttribute("download") &&
    !event.defaultPrevented &&
    (!target || ["_self", "_top", "_parent"].includes(target.toLowerCase())) &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    isSameDocumentFragment(link)
  );
}

function initializeSectionCopy(t, beginCopy, setCopyLabel) {
  const data = document.getElementById("section-markdown");
  if (!data) return;
  const sections = JSON.parse(data.textContent);
  const labels = import("./heading-text.js").catch((cause) => {
    console.error("Section heading labels unavailable", cause);
  });
  for (const [id, markdown] of Object.entries(sections)) {
    const heading = document
      .getElementById(id)
      ?.querySelector(
        ':scope > h2:not([hidden], [inert], [aria-hidden="true" i])',
      );
    if (!heading) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "section-copy";
    let title;
    const updateName = (action) => {
      if (title) button.setAttribute("aria-label", `${action}: ${title}`);
    };
    labels
      .then((module) => {
        if (!module) return;
        title = module.headingText(heading, (node) =>
          node.matches("button, .anchor-btn"),
        );
        updateName(button.textContent);
      })
      .catch((cause) => {
        console.error(`Section heading label unavailable for #${id}`, cause);
      });
    const setLabel = (getText) => {
      setCopyLabel(button, () => {
        const action = getText();
        updateName(action);
        return action;
      });
    };
    const idleLabel = () => t("Copy section as Markdown");
    setLabel(idleLabel);
    button.setAttribute("aria-live", "polite");
    heading.after(button);

    let reset;
    button.addEventListener("click", async (event) => {
      if (event.defaultPrevented) return;
      const { isCurrent, canSelect } = beginCopy();
      try {
        await navigator.clipboard.writeText(markdown);
        if (!isCurrent()) return;
        setLabel(() => t("Copied"));
        window.clearTimeout(reset);
        reset = window.setTimeout(() => {
          setLabel(idleLabel);
        }, 2000);
      } catch {
        if (!canSelect()) return;
        window.clearTimeout(reset);
        setLabel(idleLabel);
        const field = document.createElement("textarea");
        field.className = "section-selection";
        field.readOnly = true;
        field.value = markdown;
        const forgetLabel = setCopyLabel(
          field,
          () => t("Copy manually"),
          "ariaLabel",
        );
        field.addEventListener("blur", () => {
          forgetLabel();
          field.remove();
        });
        field.addEventListener("keydown", (event) => {
          if (!event.defaultPrevented && event.key === "Escape") button.focus();
        });
        button.after(field);
        field.focus();
        field.select();
      }
    });
  }
}

initializeWebsite().catch((cause) => {
  console.error("Website initialization failed", cause);
});

initializeScrollableCode();

function isSameDocumentFragment(link) {
  return link.href.split("#", 1)[0] === window.location.href.split("#", 1)[0];
}

function initializeScrollableCode() {
  const blocks = Array.from(document.querySelectorAll("pre"));
  if (blocks.length === 0) return;
  const owned = new WeakSet();
  const sync = () => {
    for (const block of blocks) {
      if (block.scrollWidth > block.clientWidth) {
        if (block.hasAttribute("tabindex")) continue;
        block.tabIndex = 0;
        owned.add(block);
      } else if (owned.has(block)) {
        block.removeAttribute("tabindex");
        owned.delete(block);
      }
    }
  };
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(() => {
      scheduled = false;
      sync();
    });
  };
  window.addEventListener("resize", schedule, { passive: true });
  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(schedule);
    blocks.forEach((block) => observer.observe(block));
  }
  sync();
}

function distinguishCopyCommands() {
  const groups = new Map();
  for (const button of document.querySelectorAll(
    ".code-header > span + button[data-copy][aria-label]",
  )) {
    const name = button.getAttribute("aria-label");
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(button);
  }
  for (const [name, buttons] of groups) {
    if (buttons.length < 2) continue;
    for (const button of buttons) {
      const context = button.previousElementSibling?.textContent.trim();
      if (context) button.setAttribute("aria-label", `${name}: ${context}`);
    }
  }
}

const headerNavigation = document.querySelector(".site-header .navigation");
headerNavigation?.addEventListener("focusin", (event) => {
  const link = event.target;
  if (
    link.matches("a:focus-visible") &&
    headerNavigation.scrollWidth > headerNavigation.clientWidth
  ) {
    link.scrollIntoView({
      behavior: "instant",
      block: "nearest",
      inline: "nearest",
      container: "nearest",
    });
  }
});
