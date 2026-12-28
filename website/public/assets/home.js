function initializePercentDemo() {
  let t = (message) => message;

  const demo = document.querySelector("[data-percent-demo]");
  if (demo === null) return;
  const display = demo.querySelector("[data-percent-display]");
  const expression = demo.querySelector("[data-percent-expression]");
  const status = demo.querySelector("[data-percent-status]");
  const equals = demo.querySelector('[data-percent-key="equals"]');
  const operations = demo.querySelectorAll("[data-percent-operation]");
  let operation = "add";
  let stage = "input";

  const render = () => {
    const adding = operation === "add";
    const previous = 200;
    const current = 10;
    const percent = adding ? (current * previous) / 100 : current / 100;
    const result = adding ? previous + percent : previous * percent;
    const operator = adding ? "+" : "×";
    expression.textContent =
      stage === "result" ? `200 ${operator} ${percent} =` : `200 ${operator}`;
    display.textContent = String(
      stage === "input" ? current : stage === "percent" ? percent : result,
    );
    equals.disabled = stage !== "percent";
    status.replaceChildren(
      stage === "input"
        ? t("Press % to see what happens to 10.")
        : stage === "percent"
          ? adding
            ? t("10% of 200 is 20. Press = to add it.")
            : t("For multiplication, 10 becomes 0.1. Press = to multiply.")
          : equation(`200 ${operator} ${percent} = ${result}.`),
    );
  };

  function equation(text) {
    const value = document.createElement("bdi");
    value.dir = "ltr";
    value.textContent = text;
    return value;
  }

  operations.forEach((button) => {
    button.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      operation = button.getAttribute("data-percent-operation");
      stage = "input";
      operations.forEach((candidate) => {
        candidate.setAttribute("aria-pressed", String(candidate === button));
      });
      render();
    });
  });
  demo.querySelectorAll("[data-percent-key]").forEach((button) => {
    button.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      const key = button.getAttribute("data-percent-key");
      stage =
        key === "reset" ? "input" : key === "percent" ? "percent" : "result";
      if (stage === "result" && document.activeElement === equals)
        demo.querySelector('[data-percent-key="reset"]').focus();
      render();
    });
  });
  demo.querySelector(".percent-operation").hidden = false;
  demo.querySelector(".percent-controls").hidden = false;
  render();
  import("./i18n.js").then(
    ({ t: translate }) => {
      t = translate;
      render();
    },
    (cause) => {
      console.error("Percent demo translation failed", cause);
    },
  );
}

function homeFragmentTarget(hash) {
  const fragment = hash.slice(1).split(":~:", 1)[0];
  if (!fragment) return null;
  const exact = document.getElementById(fragment);
  if (exact) return exact;
  try {
    return document.getElementById(decodeURIComponent(fragment));
  } catch {
    return null;
  }
}

function initializeHomeNavigation() {
  const menu = document.querySelector("[data-home-nav]");
  if (menu === null) return;
  const currentLabel = menu.querySelector("[data-home-nav-current]");
  if (currentLabel === null) return;
  const entries = Array.from(menu.querySelectorAll('a[href^="#"]'))
    .filter((link) => window.isSameDocumentFragment?.(link))
    .map((link) => ({
      link,
      target: homeFragmentTarget(link.getAttribute("href")),
    }))
    .filter((entry) => entry.target !== null);
  if (entries.length === 0) return;

  let sidebarLayout = window.getComputedStyle(menu).position === "fixed";
  menu.open = sidebarLayout;

  const updatePosition = () => {
    const offset = sidebarLayout ? 40 : 88;
    let current = entries[0];
    entries.forEach((entry) => {
      if (entry.target.getBoundingClientRect().top <= offset) current = entry;
    });
    if (
      window.scrollY + window.innerHeight >=
      document.documentElement.scrollHeight - 2
    ) {
      const selected =
        entries.find((entry) => entry.link.hash === window.location.hash) ??
        entries.find((entry) => entry.target.matches(":target"));
      const selectedTop = selected?.target.getBoundingClientRect().top;
      current =
        selectedTop !== undefined &&
        selectedTop >= 0 &&
        selectedTop < window.innerHeight
          ? selected
          : window.scrollY > 0
            ? entries[entries.length - 1]
            : entries[0];
    }
    entries.forEach((entry) => {
      if (entry === current)
        entry.link.setAttribute("aria-current", "location");
      else entry.link.removeAttribute("aria-current");
    });
    currentLabel.textContent = current.link.textContent;
    return current.link;
  };
  const summary = menu.querySelector("summary");
  const updateLayout = () => {
    const nextSidebarLayout =
      window.getComputedStyle(menu).position === "fixed";
    const summaryBecomesHidden =
      nextSidebarLayout && !sidebarLayout && document.activeElement === summary;
    if (nextSidebarLayout !== sidebarLayout) {
      sidebarLayout = nextSidebarLayout;
      if (!sidebarLayout && menu.contains(document.activeElement))
        summary?.focus({ preventScroll: true });
      menu.open = sidebarLayout;
    }
    const currentLink = updatePosition();
    if (summaryBecomesHidden) currentLink.focus();
  };
  let scheduled = false;
  const schedulePosition = () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(() => {
      scheduled = false;
      updateLayout();
    });
  };
  entries.forEach(({ link, target }) => {
    link.addEventListener("click", (event) => {
      if (!window.isPlainFragmentClick?.(event)) return;
      if (!sidebarLayout) menu.open = false;
      const heading = target.querySelector("h1, h2") ?? target;
      if (heading.tabIndex < 0 && !heading.hasAttribute("tabindex"))
        heading.setAttribute("tabindex", "-1");
      window.requestAnimationFrame(() =>
        heading.focus({ preventScroll: true }),
      );
    });
  });
  const dismiss = () => {
    if (sidebarLayout || !menu.open) return false;
    menu.open = false;
    return true;
  };
  menu.addEventListener("keydown", (event) => {
    if (!event.defaultPrevented && event.key === "Escape" && dismiss())
      summary?.focus();
  });
  const dismissOutside = (event) => {
    if (!menu.contains(event.target)) dismiss();
  };
  document.addEventListener("pointerdown", dismissOutside);
  document.addEventListener("focusin", dismissOutside);
  window.addEventListener("scroll", schedulePosition, { passive: true });
  window.addEventListener("resize", schedulePosition, { passive: true });
  window.addEventListener("hashchange", schedulePosition);
  window.addEventListener("load", schedulePosition);
  document.addEventListener("toggle", schedulePosition, true);
  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(schedulePosition);
    entries.forEach(({ target }) =>
      observer.observe(target, { box: "border-box" }),
    );
  }
  updateLayout();
}

function listenForMotionChanges(media, listener) {
  if (typeof media.addEventListener === "function")
    media.addEventListener("change", listener);
  else media.addListener(listener);
}

function initializeShowcaseTabs() {
  const root = document.querySelector("[data-showcase-tabs]");
  if (root === null) return;
  const tablist = root.querySelector('[role="tablist"]');
  if (tablist === null) return;
  const tabs = [...tablist.querySelectorAll('[role="tab"]')];
  const progress = root.querySelector(".showcase-progress");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  const duration = 7000;
  let current = 0;
  let animation = null;
  let stoppedForInteraction = root.matches(":focus-within");
  let inViewport = !("IntersectionObserver" in window);

  const select = (index, focus) => {
    current = (index + tabs.length) % tabs.length;
    tabs.forEach((tab, position) => {
      const selected = position === current;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden =
        !selected;
    });
    if (focus) tabs[current].focus();
  };

  const stop = () => {
    if (animation === null) return;
    animation.onfinish = null;
    animation.cancel();
    animation = null;
  };

  const stopForInteraction = () => {
    stoppedForInteraction = true;
    stop();
  };

  const canRotate = () =>
    inViewport && !still.matches && !stoppedForInteraction && !document.hidden;
  const play = () => {
    stop();
    if (!canRotate()) return;
    if (typeof progress?.animate !== "function") return;
    animation = progress.animate(
      [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      { duration, easing: "linear" },
    );
    animation.onfinish = () => {
      select(current + 1, false);
      play();
    };
    if (root.matches(":hover")) animation.pause();
  };

  const activate = (index, focus) => {
    stopForInteraction();
    const previous = tabs[current];
    select(index, focus);
    const tab = tabs[current];
    if (tab === previous) return;
    const target = homeFragmentTarget(window.location.hash);
    if (!target) return;
    const url = new URL(window.location.href);
    if (target === previous) url.hash = tab.id;
    else if (target.id === previous.getAttribute("aria-controls"))
      url.hash = tab.getAttribute("aria-controls");
    else return;
    window.history.replaceState(window.history.state, "", url);
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      activate(index, false);
    });
    tab.addEventListener("keydown", (event) => {
      if (event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
        return;
      const rightStep = getComputedStyle(tablist).direction === "rtl" ? -1 : 1;
      const target = {
        ArrowRight: current + rightStep,
        ArrowLeft: current - rightStep,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      activate(target, true);
    });
  });
  const syncPlayback = () => {
    if (!canRotate()) animation?.pause();
    else if (animation === null) play();
    else if (root.matches(":hover")) animation.pause();
    else animation.play();
  };
  root.addEventListener("pointerenter", syncPlayback);
  root.addEventListener("pointerleave", syncPlayback);
  root.addEventListener("focusin", stopForInteraction);
  listenForMotionChanges(still, () => {
    if (still.matches) stop();
    else syncPlayback();
  });
  document.addEventListener("visibilitychange", syncPlayback);
  if ("IntersectionObserver" in window) {
    new window.IntersectionObserver(([entry]) => {
      inViewport = entry.isIntersecting;
      syncPlayback();
    }).observe(root);
  }
  const revealPanel = () => {
    const target = homeFragmentTarget(window.location.hash);
    if (!target || !root.contains(target)) return;
    const index = tabs.findIndex(
      (tab) =>
        tab === target || tab.getAttribute("aria-controls") === target.id,
    );
    if (index < 0) return;
    stopForInteraction();
    select(index, false);
    target.scrollIntoView({ block: "nearest" });
  };
  window.addEventListener("hashchange", revealPanel);
  tablist.hidden = false;
  revealPanel();
  syncPlayback();
}

function initializeHeroArt() {
  const art = document.querySelector(".home-art");
  if (art === null) return;
  const video = art.querySelector("video");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const syncPlayback = () => {
    if (
      reduced.matches ||
      document.hidden ||
      getComputedStyle(art).display === "none"
    ) {
      if (!video.paused) video.pause();
      return;
    }
    if (video.ended || !video.paused) return;
    video.play().catch(() => {});
  };
  syncPlayback();
  listenForMotionChanges(reduced, syncPlayback);
  window.addEventListener("website-theme-change", syncPlayback);
  document.addEventListener("visibilitychange", syncPlayback);
}

initializeHeroArt();
initializePercentDemo();
initializeHomeNavigation();
initializeShowcaseTabs();
