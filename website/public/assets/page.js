function isAriaHidden(node) {
  return (node.getAttribute?.("aria-hidden") ?? "").toLowerCase() === "true";
}

function headingLabel(heading) {
  for (let parent = heading.parentNode; parent; parent = parent.parentNode) {
    if (
      parent.nodeType === 1 &&
      (parent.hidden ||
        parent.inert ||
        isAriaHidden(parent) ||
        (parent.tagName === "DETAILS" &&
          !parent.open &&
          !Array.from(parent.children)
            .find((child) => child.tagName === "SUMMARY")
            ?.contains(heading)))
    )
      return "";
  }
  if (!heading.childNodes) return heading.textContent.trim();
  const collect = (node) => {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1 || node.hidden || node.inert) return "";
    if (isAriaHidden(node)) return "";
    if (["script", "style", "noscript"].includes(node.localName)) return "";
    if (node.tagName === "BR") return " ";
    if (node.tagName === "IMG") return node.getAttribute("alt") ?? "";
    return Array.from(node.childNodes, collect).join("");
  };
  return collect(heading).replace(/\s+/g, " ").trim();
}

function createElement(tag, className, attributes) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (attributes) {
    Object.entries(attributes).forEach(([key, value]) => {
      node.setAttribute(key, value);
    });
  }
  return node;
}

function initializeScrollProgress() {
  const bar = createElement("div", "scroll-progress", {
    "aria-hidden": "true",
  });
  document.body.appendChild(bar);

  let ticking = false;
  const update = () => {
    ticking = false;
    const root = document.documentElement;
    const max = root.scrollHeight - root.clientHeight;
    const ratio = max > 0 ? window.scrollY / max : 0;
    const progress = Math.min(1, Math.max(0, ratio));
    bar.style.transform = `scaleX(${progress})`;
  };
  const schedule = () => {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(update);
  };

  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule, { passive: true });
  if ("ResizeObserver" in window)
    new ResizeObserver(schedule).observe(document.body);
  update();
}

function createToast() {
  const toast = createElement("div", "toast", {
    role: "status",
    "aria-live": "polite",
  });
  document.body.appendChild(toast);
  let timer;
  return (message) => {
    toast.textContent = message;
    toast.classList.add("is-visible");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      toast.classList.remove("is-visible");
    }, 1800);
  };
}

function initializeSectionEnhancements(t) {
  const sections = Array.from(
    document.querySelectorAll(".article-section[id]"),
  );
  const headings = sections
    .map((section) => {
      for (const heading of section.querySelectorAll("h2")) {
        if (heading.closest(".article-section[id]") !== section) continue;
        const text = headingLabel(heading);
        if (text !== "") return { section, heading, text };
      }
      return null;
    })
    .filter((heading) => heading !== null);

  const announce = createToast();
  const labelUpdates = [];
  const relabel = () => labelUpdates.forEach((update) => update());
  let copyRevision = 0;
  let syncCurrent = () => {};
  headings.forEach(({ section, heading, text }) => {
    const button = createElement("button", "anchor-btn", { type: "button" });
    const updateLabel = () =>
      button.setAttribute(
        "aria-label",
        t("Copy link to section: {heading}", { heading: text }),
      );
    updateLabel();
    labelUpdates.push(updateLabel);
    button.textContent = "#";
    button.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      const url = new URL(sectionFragment(section), window.location.href).href;
      window.history.replaceState(window.history.state, "", url);
      syncCurrent(section.id);
      const revision = ++copyRevision;
      const write = copySectionLink(url);
      if (write) {
        write.then(
          () => {
            if (revision === copyRevision) announce(t("Link copied"));
          },
          () => {
            if (revision === copyRevision)
              announce(t("Link added to address bar"));
          },
        );
      } else {
        announce(t("Link added to address bar"));
      }
    });
    if (!heading.hasAttribute("aria-label"))
      heading.setAttribute("aria-label", text);
    heading.appendChild(button);
  });

  const main = document.getElementById("main");
  const article = document.querySelector(".article");
  if (
    main === null ||
    article === null ||
    main.querySelector(".contents") !== null ||
    headings.length < 3
  ) {
    return relabel;
  }

  const tocLabel = t("On this page");
  const nav = createElement("nav", "toc", { "aria-label": tocLabel });
  const title = createElement("p");
  title.textContent = tocLabel;
  const updateTocLabel = () => {
    title.textContent = t("On this page");
    nav.setAttribute("aria-label", title.textContent);
  };
  labelUpdates.push(updateTocLabel);
  const list = createElement("ol");
  const links = new Map();

  headings.forEach(({ section, text }) => {
    const item = createElement("li");
    const link = createElement("a", "", { href: sectionFragment(section) });
    link.textContent = text;
    item.appendChild(link);
    list.appendChild(item);
    links.set(section.id, link);
  });

  nav.appendChild(title);
  nav.appendChild(list);
  main.classList.add("has-toc");
  article.after(nav);

  const entries = headings.map(({ section }) => ({
    section,
    link: links.get(section.id),
  }));
  let scheduled = false;
  let copiedLink;
  const markCurrent = (currentLink) => {
    entries.forEach(({ link }) => {
      if (link === currentLink) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    });
  };
  const updateCurrent = () => {
    scheduled = false;
    if (copiedLink !== undefined) {
      markCurrent(copiedLink);
      copiedLink = undefined;
      return;
    }
    const offset = Math.max(88, Math.round(window.innerHeight * 0.2));
    let current = entries[0];
    entries.forEach((entry) => {
      if (entry.section.getBoundingClientRect().top <= offset) {
        current = entry;
      }
    });
    if (
      window.scrollY + window.innerHeight >=
      document.documentElement.scrollHeight - 2
    ) {
      const selected =
        entries.find((entry) => entry.link.hash === window.location.hash) ??
        entries.find((entry) => entry.section.matches(":target"));
      const selectedTop = selected?.section.getBoundingClientRect().top;
      current =
        selectedTop !== undefined &&
        selectedTop >= 0 &&
        selectedTop < window.innerHeight
          ? selected
          : window.scrollY > 0
            ? entries[entries.length - 1]
            : entries[0];
    }
    markCurrent(current.link);
  };
  const scheduleUpdate = () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(updateCurrent);
  };
  syncCurrent = (id) => {
    copiedLink = links.get(id);
    scheduleUpdate();
  };
  window.addEventListener("scroll", scheduleUpdate, { passive: true });
  window.addEventListener("resize", scheduleUpdate, { passive: true });
  window.addEventListener("hashchange", scheduleUpdate);
  document.addEventListener("toggle", scheduleUpdate, true);
  if ("ResizeObserver" in window)
    new ResizeObserver(scheduleUpdate).observe(article);
  updateCurrent();
  return relabel;
}

function copySectionLink(url) {
  try {
    return navigator.clipboard?.writeText?.(url);
  } catch {
    return undefined;
  }
}

function sectionFragment({ id }) {
  return "#" + (id.includes(":~:") ? encodeURIComponent(id) : id);
}

function initializePageEnhancements() {
  let translate = (message, values = {}) =>
    message.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (match, key) =>
      Object.hasOwn(values, key) ? String(values[key]) : match,
    );
  initializeScrollProgress();
  const relabel = initializeSectionEnhancements((message, values) =>
    translate(message, values),
  );
  import("./i18n.js").then(
    ({ t }) => {
      translate = t;
      relabel();
    },
    (cause) => console.error("Page label translation failed", cause),
  );
}

initializePageEnhancements();
