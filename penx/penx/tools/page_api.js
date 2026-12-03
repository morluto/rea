/* Clean-room PenX browser page API (`window.__pencil`) for local DOM inspection,
 * element picking, scrolling, content measurement, and DOM snapshot crawling (roadmap M4).
 */
(() => {
  if (window.__pencil) return;

  let pickedEl = null;
  let isolatedState = null;

  function pageRect(el) {
    if (!el || !el.getBoundingClientRect) return null;
    const r = el.getBoundingClientRect();
    return {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      width: r.width,
      height: r.height,
    };
  }

  function makePicker() {
    return {
      selectBySelector(sel) {
        try {
          const el = document.querySelector(sel);
          if (!el) return null;
          pickedEl = el;
          return {
            element: {
              tag: el.tagName ? el.tagName.toLowerCase() : "",
              id: el.id || "",
              className: typeof el.className === "string" ? el.className : "",
              selector: sel,
            },
          };
        } catch {
          return null;
        }
      },
      getSelectedRect() {
        return pageRect(pickedEl);
      },
      cancel() {
        pickedEl = null;
      },
    };
  }

  function expandSvgUses(svgEl) {
    const clone = svgEl.cloneNode(true);
    const uses = [...clone.querySelectorAll("use")];
    for (const u of uses) {
      const href = u.getAttribute("href") || u.getAttribute("xlink:href") || "";
      if (!href.startsWith("#")) continue;
      const targetId = href.slice(1);
      const ref = clone.getElementById ? clone.getElementById(targetId) : null;
      const src = ref || document.getElementById(targetId);
      if (!src) continue;
      const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
      const x = parseFloat(u.getAttribute("x") || "0") || 0;
      const y = parseFloat(u.getAttribute("y") || "0") || 0;
      const tf = u.getAttribute("transform") || "";
      if (x || y) g.setAttribute("transform", `${tf} translate(${x} ${y})`.trim());
      else if (tf) g.setAttribute("transform", tf);
      for (const attr of ["fill", "stroke", "stroke-width", "opacity", "class"]) {
        if (u.hasAttribute(attr)) g.setAttribute(attr, u.getAttribute(attr));
      }
      if (src.tagName && src.tagName.toLowerCase() === "symbol") {
        for (const child of src.childNodes) g.appendChild(child.cloneNode(true));
      } else {
        const dup = src.cloneNode(true);
        dup.removeAttribute("id");
        g.appendChild(dup);
      }
      u.replaceWith(g);
    }
    if (!clone.getAttribute("xmlns")) {
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    return new XMLSerializer().serializeToString(clone);
  }

  function extractBgUrl(bgImage) {
    if (!bgImage || bgImage === "none") return null;
    const m = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(bgImage);
    return m ? m[2] : null;
  }

  function collectFontFaces() {
    const out = [];
    for (const sheet of document.styleSheets || []) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      if (!rules) continue;
      for (const rule of rules) {
        if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
        const st = rule.style;
        const family = (st.getPropertyValue("font-family") || "").replace(/^['"]|['"]$/g, "").trim();
        const src = st.getPropertyValue("src") || "";
        const m = /url\(\s*(['"]?)(.*?)\1\s*\)(?:\s*format\(\s*(['"]?)(.*?)\3\s*\))?/i.exec(src);
        if (!family || !m) continue;
        let url = m[2];
        try {
          url = new URL(url, sheet.href || document.baseURI).href;
        } catch {}
        const wRaw = (st.getPropertyValue("font-weight") || "400").trim();
        const wParts = wRaw.split(/\s+/).map((v) => parseInt(v, 10)).filter((n) => !Number.isNaN(n));
        const weight = wParts.length >= 2 ? [wParts[0], wParts[1]] : (wParts[0] || 400);
        const italic = (st.getPropertyValue("font-style") || "").toLowerCase().includes("italic");
        out.push({ family, url, cssFormat: m[4] || null, weight, italic });
      }
    }
    return out;
  }

  function styledTree(el, depth = 0) {
    if (!el || depth > 8) return "";
    const cs = getComputedStyle(el);
    if (cs.display === "none") return "";
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".")
      : "";
    const r = el.getBoundingClientRect();
    const styleBits = [
      `box=${Math.round(r.width)}x${Math.round(r.height)}`,
      cs.display !== "block" ? `display=${cs.display}` : "",
      cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? `bg=${cs.backgroundColor}` : "",
      cs.color ? `color=${cs.color}` : "",
      `font=${cs.fontSize}/${cs.fontWeight} ${cs.fontFamily.split(",")[0].trim()}`,
    ].filter(Boolean).join(" ");
    const directText = [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent.trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 120);
    const pad = "  ".repeat(depth);
    let line = `${pad}<${tag}${id}${cls}> [${styleBits}]`;
    if (directText) line += ` ${JSON.stringify(directText)}`;
    const lines = [line];
    for (const c of el.children || []) {
      const sub = styledTree(c, depth + 1);
      if (sub) lines.push(sub);
    }
    return lines.join("\n");
  }

  const MAX_NODES = 1500;

  function crawlNode(el, originX, originY, state) {
    if (!el || state.count >= MAX_NODES) {
      state.truncated = true;
      return null;
    }
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (["script", "style", "noscript", "meta", "link", "head", "title"].includes(tag)) return null;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return null;

    const r = el.getBoundingClientRect();
    const x = r.left + window.scrollX - originX;
    const y = r.top + window.scrollY - originY;
    const w = r.width;
    const h = r.height;
    if (w < 0.5 && h < 0.5 && el.children.length === 0) return null;

    state.count += 1;

    const node = {
      tag,
      id: el.id || "",
      className: typeof el.className === "string" ? el.className : "",
      rect: { x, y, w, h },
      style: {
        display: cs.display,
        flexDirection: cs.flexDirection,
        flexWrap: cs.flexWrap,
        alignItems: cs.alignItems,
        justifyContent: cs.justifyContent,
        gap: cs.gap,
        rowGap: cs.rowGap,
        columnGap: cs.columnGap,
        paddingTop: cs.paddingTop,
        paddingRight: cs.paddingRight,
        paddingBottom: cs.paddingBottom,
        paddingLeft: cs.paddingLeft,
        backgroundColor: cs.backgroundColor,
        backgroundImage: cs.backgroundImage,
        backgroundSize: cs.backgroundSize,
        backgroundPosition: cs.backgroundPosition,
        color: cs.color,
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle,
        lineHeight: cs.lineHeight,
        letterSpacing: cs.letterSpacing,
        textAlign: cs.textAlign,
        textDecorationLine: cs.textDecorationLine,
        borderTopWidth: cs.borderTopWidth,
        borderRightWidth: cs.borderRightWidth,
        borderBottomWidth: cs.borderBottomWidth,
        borderLeftWidth: cs.borderLeftWidth,
        borderTopColor: cs.borderTopColor,
        borderRightColor: cs.borderRightColor,
        borderBottomColor: cs.borderBottomColor,
        borderLeftColor: cs.borderLeftColor,
        borderTopStyle: cs.borderTopStyle,
        borderTopLeftRadius: cs.borderTopLeftRadius,
        borderTopRightRadius: cs.borderTopRightRadius,
        borderBottomRightRadius: cs.borderBottomRightRadius,
        borderBottomLeftRadius: cs.borderBottomLeftRadius,
        boxShadow: cs.boxShadow,
        opacity: cs.opacity,
        overflowX: cs.overflowX,
        overflowY: cs.overflowY,
        transform: cs.transform,
        clipPath: cs.clipPath,
        objectFit: cs.objectFit,
        mixBlendMode: cs.mixBlendMode,
      },
      children: [],
    };

    if (tag === "svg") {
      node.svgSource = expandSvgUses(el);
      const vb = el.getAttribute("viewBox");
      if (vb) node.viewBox = vb;
      return node;
    }

    if (tag === "img") {
      const rawSrc = el.getAttribute("src") || el.currentSrc || "";
      if (rawSrc) {
        try {
          node.imageSrc = new URL(rawSrc, document.baseURI).href;
        } catch {
          node.imageSrc = rawSrc;
        }
      }
      if (el.naturalWidth && el.naturalHeight) {
        node.naturalSize = { w: el.naturalWidth, h: el.naturalHeight };
      }
      return node;
    }

    if (tag === "canvas" || tag === "video") {
      if (tag === "canvas") {
        try {
          node.imageSrc = el.toDataURL("image/png");
        } catch {
          node.captureRect = { x: r.left + window.scrollX, y: r.top + window.scrollY, w, h };
        }
      } else {
        node.captureRect = { x: r.left + window.scrollX, y: r.top + window.scrollY, w, h };
      }
      return node;
    }

    const bgUrl = extractBgUrl(cs.backgroundImage);
    if (bgUrl) {
      try {
        node.bgImageUrl = new URL(bgUrl, document.baseURI).href;
      } catch {
        node.bgImageUrl = bgUrl;
      }
    }

    const hasElementChildren = el.children && el.children.length > 0;
    if (!hasElementChildren) {
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (text) node.text = text;
      return node;
    }

    for (const child of el.childNodes) {
      if (state.count >= MAX_NODES) {
        state.truncated = true;
        break;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const txt = (child.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        const tr = range.getBoundingClientRect();
        if (tr.width > 0.5 && tr.height > 0.5) {
          state.count += 1;
          node.children.push({
            tag: "#text",
            rect: {
              x: tr.left + window.scrollX - (r.left + window.scrollX),
              y: tr.top + window.scrollY - (r.top + window.scrollY),
              w: tr.width,
              h: tr.height,
            },
            text: txt,
            style: node.style,
            children: [],
          });
        }
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const sub = crawlNode(child, r.left + window.scrollX, r.top + window.scrollY, state);
        if (sub) node.children.push(sub);
      }
    }
    return node;
  }

  const api = {
    picker: null,
    devicePixelRatio() {
      return window.devicePixelRatio || 1;
    },
    allowsVerticalScrolling() {
      const de = document.documentElement;
      const body = document.body;
      const cs = getComputedStyle(de);
      const bcs = body ? getComputedStyle(body) : null;
      if (cs.overflowY === "hidden" && (!bcs || bcs.overflowY === "hidden")) return false;
      return Math.max(de.scrollHeight, body ? body.scrollHeight : 0) > window.innerHeight + 1;
    },
    scrollPosition() {
      return { x: window.scrollX, y: window.scrollY };
    },
    scrollTo(x, y) {
      window.scrollTo(x, y);
    },
    settleScroll(x, y) {
      window.scrollTo(x, y);
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    waitForRepaint() {
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    measureContentEdges() {
      const body = document.body;
      if (!body) return null;
      let left = Infinity, top = Infinity, right = 0, bottom = 0;
      const els = body.querySelectorAll("*");
      if (els.length === 0) {
        const r = body.getBoundingClientRect();
        return { left: 0, top: 0, right: Math.max(r.right, window.innerWidth), bottom: Math.max(r.bottom, window.innerHeight) };
      }
      for (const el of els) {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        left = Math.min(left, r.left + window.scrollX);
        top = Math.min(top, r.top + window.scrollY);
        right = Math.max(right, r.right + window.scrollX);
        bottom = Math.max(bottom, r.bottom + window.scrollY);
      }
      if (!Number.isFinite(left)) return null;
      return {
        left: Math.max(0, left),
        top: Math.max(0, top),
        right: Math.max(right, document.documentElement.scrollWidth),
        bottom: Math.max(bottom, document.documentElement.scrollHeight),
      };
    },
    resetPicker() {
      pickedEl = null;
      api.picker = makePicker();
      return api.picker;
    },
    exportDom(kind) {
      const el = pickedEl || document.body;
      if (!el) return null;
      if (kind === "element") {
        return el.outerHTML.slice(0, 32000);
      }
      if (kind === "styled-tree") {
        return styledTree(el, 0);
      }
      return null;
    },
    isolateForCapture() {
      isolatedState = null;
      return false;
    },
    restoreAfterCapture() {
      isolatedState = null;
    },
    crawl() {
      const target = pickedEl || document.body || document.documentElement;
      if (!target) return null;
      const r = target.getBoundingClientRect();
      const state = { count: 0, truncated: false };
      const root = crawlNode(target, r.left + window.scrollX, r.top + window.scrollY, state);
      if (root && !pickedEl) {
        const de = document.documentElement;
        root.rect.w = Math.max(root.rect.w, de.clientWidth || window.innerWidth);
        root.rect.h = Math.max(root.rect.h, de.scrollHeight || window.innerHeight);
      }
      return {
        url: window.location.href,
        title: document.title || "",
        viewport: { width: window.innerWidth, height: window.innerHeight },
        truncated: state.truncated,
        fontFaces: collectFontFaces(),
        root,
      };
    },
  };

  window.__pencil = api;
})();
