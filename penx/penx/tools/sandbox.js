// penx `execute` runtime. Runs inside a dedicated Worker (no DOM; the page's CSP blocks every network
// request) and implements the API of Pen's execute.md on the plain JSON document.
//
// Ported from Pen 2.0.0 `node_modules/@ha/headless/dist/preview-process.mjs` (snapshot
// extracted-snapshot.zip): the API prelude `sVe` (Get argument parsing, visitor contexts, Print, globals
// export), the root aliases `r9`, argument checks and messages of handleInsert/Copy/Update/Move/Delete/
// SetVariables/FindEmptySpace/Get, path lookup `y9` (id, then unique name, then page-name hint), and the
// error line format `- \`<source line>\`: <error>`.
// Pen runs these on its scene graph; penx lays the JSON out with a port of Pen's layout pass `Jz`
// (headless `Gz`/`Kz`/`qz`), and Get's `ctx.bounds`/`ctx.problems` (`n9`) and FindEmptySpace
// (`findEmptySpaceOnCanvas`) read that layout.
// - unverified: text is measured with this Worker's canvas and the installed fonts, not Pen's Skia and fonts;
// - unverified: flips mirror around the node's origin, and a group's box is the union of its children;
// - unverified: ids are 5 random alphanumerics (the shape of Pen's ids); a replaced last page gets "page".
// - Generate always fails (it needs a pen.dev account; penx makes no remote calls).
(() => {
  "use strict";
  const post = self.postMessage.bind(self);
  for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "WebTransport",
                   "indexedDB", "caches", "BroadcastChannel", "Worker", "SharedWorker"]) {
    try { Object.defineProperty(self, k, { value: undefined, configurable: false, writable: false }); } catch {}
  }

  const ROOT = ["document", "root", "#document", "#root"];
  const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const IDENT = /^[$A-Z_a-z][$\w]*$/;
  const EXPORT_FORMATS = ["png", "jpeg", "webp", "pdf", "svg", "html-tailwind", "html-css"]; // e9
  let S = null;

  class OpError extends Error {}
  const fail = (msg) => { throw new OpError(msg); };
  const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  const kids = (n) => (Array.isArray(n.children) ? n.children : null);

  // ---- index -------------------------------------------------------------------------------------
  function indexTree(n, parent) {
    if (!isObj(n)) return;
    if (typeof n.id === "string") S.idx.set(n.id, n);
    S.parent.set(n, parent);
    for (const c of kids(n) || []) indexTree(c, n);
  }
  function unindexTree(n) {
    if (!isObj(n)) return;
    if (typeof n.id === "string" && S.idx.get(n.id) === n) S.idx.delete(n.id);
    S.parent.delete(n);
    for (const c of kids(n) || []) unindexTree(c);
  }
  function newId() {
    for (;;) {
      let id = "";
      for (let i = 0; i < 5; i++) id += ALNUM[Math.floor(Math.random() * ALNUM.length)];
      if (!S.idx.has(id) && !S.taken.has(id)) { S.taken.add(id); return id; }
    }
  }
  function isDescendant(n, ancestor) {
    for (let p = n; p; p = S.parent.get(p)) if (p === ancestor) return true;
    return false;
  }
  function pageOf(n) {
    let p = n;
    while (p && S.parent.get(p) !== S.doc) p = S.parent.get(p);
    return p || null;
  }
  function walk(n, fn) {
    if (!isObj(n)) return;
    fn(n);
    for (const c of kids(n) || []) walk(c, fn);
  }

  // ---- paths (y9) --------------------------------------------------------------------------------
  function describe(nodes) {
    const shown = nodes.slice(0, 10).map((n) => {
      const pg = pageOf(n);
      return pg ? `${n.id} on page "${pg.name}" (${pg.id})` : n.id;
    });
    if (nodes.length > 10) shown.push(`and ${nodes.length - 10} more`);
    return shown.join(", ");
  }
  function findIn(scope, seg) {
    let byId = null;
    const byName = [];
    for (const c of kids(scope) || []) walk(c, (n) => {
      if (n.id === seg && !byId) byId = n;
      if (n.name === seg) byName.push(n);
    });
    if (byId) return byId;
    if (byName.length > 1) fail(`Found multiple descendants named '${seg}'`);
    return byName[0] || null;
  }
  function variantChildren(vnode) {
    const out = [];
    const collect = (n) => {
      if (!isObj(n)) return;
      if (isObj(n.reusable) || n.reusable === true) { out.push(n); return; }
      for (const c of kids(n) || []) collect(c);
    };
    for (const c of kids(vnode) || []) collect(c);
    return out;
  }
  function resolveVariantChild(vnode, requested) {
    const cands = variantChildren(vnode);
    if (!cands.length) return null;
    const axes = isObj(vnode.reusable) ? vnode.reusable : null;
    if (!axes) return cands[0];
    const req = isObj(requested) ? requested : {};
    const resolved = {};
    for (const [axis, vals] of Object.entries(axes)) {
      if (!Array.isArray(vals) || !vals.length) continue;
      resolved[axis] = vals.includes(req[axis]) ? req[axis] : vals[0];
    }
    for (const cand of cands) {
      if (!isObj(cand.reusable)) return cand;
      let ok = true;
      for (const [axis, val] of Object.entries(cand.reusable)) {
        if (Array.isArray(axes[axis]) && axes[axis].includes(val) && resolved[axis] !== val) { ok = false; break; }
      }
      if (ok) return cand;
    }
    return cands[0];
  }
  const target = (ref) => {
    const t = typeof ref.ref === "string" ? S.idx.get(ref.ref) || null : null;
    if (t && t.type === "variants") return resolveVariantChild(t, ref.variant) || t;
    return t;
  };
  // -> null | {node} | {node, instance, key}: `node` is the stored node, or the component node an instance shows.
  function lookup(path) {
    const segs = path.split("/");
    let cur = null, instance = null, key = "";
    for (const seg of segs) {
      let found;
      if (cur === null) {
        found = S.idx.get(seg);
        if (!found) {
          const byName = [];
          for (const n of S.idx.values()) if (n.name === seg && n.type !== "page") byName.push(n);
          if (byName.length > 1) fail(`'${seg}' matches ${byName.length} nodes in the document: ${describe(byName)}. Pass one of them by id.`);
          found = byName[0];
        }
        if (!found) {
          const pages = (S.doc.children || []).filter((p) => p.name === seg).map((p) => p.id);
          if (pages.length) fail(`'${seg}' is the name of a page. Pages are nodes, so pass it by id: ${pages.join(", ")}.`);
          return null;
        }
      } else {
        const scope = cur.type === "ref" ? target(cur) : cur;
        if (!scope) return null;
        found = findIn(scope, seg);
        if (!found) return null;
        // the key Pen's Pce gives the node (see expand)
        if (cur.type === "ref") {
          if (instance === null) { instance = cur; key = found.id; } else key = `${key}/${found.id}`;
        } else if (instance) key = lastReplaced(key, found.id);
      }
      cur = found;
    }
    return instance ? { node: cur, instance, key } : { node: cur };
  }
  function real(path, what) {
    const r = lookup(path);
    if (!r) return null;
    if (r.instance) fail(`'${path}' is inside the instance '${r.instance.id}'; penx can only ${what} nodes stored in the document`);
    return r.node;
  }
  // descendants keys may be ids, instance paths or unique names inside the component (b9)
  function normalizeDescendants(component, ref, map) {
    if (!isObj(map)) return map;
    const out = {};
    for (const [k, v] of Object.entries(map)) {
      let key = k;
      if (component) {
        let cur = component, crossed = true;
        key = "";
        for (const seg of k.split("/")) {
          const f = findIn(cur, seg);
          if (!f) fail(`There is no '${k}' under '${ref}'!`);
          // the key Pen's Pce gives the node (see expand)
          key = !key ? f.id : crossed ? `${key}/${f.id}` : lastReplaced(key, f.id);
          crossed = f.type === "ref" && !!target(f);
          cur = crossed ? target(f) : f;
        }
      }
      out[key] = v;
    }
    return out;
  }

  // ---- node data -----------------------------------------------------------------------------------
  function freshIds(n, map) {
    walk(n, (x) => {
      const id = newId();
      if (typeof x.id === "string") map.set(x.id, id);
      x.id = id;
    });
    return n;
  }
  function recordReplacedIds(data) {
    walk(data, (x) => { if (typeof x.id === "string") S.replaced.push([x.id, null, x]); });
  }
  function noteReplaced() {
    for (const r of S.replaced) if (r[1] === null) r[1] = r[2].id;
  }
  function named(n) { if (typeof n.name === "string" && n.name) S.created.push([n.name, n.id]); }
  function checkNodeData(op, n, which) {
    if (!isObj(n)) fail(`${which} argument of ${op} operation must be an object with node properties!`);
    if (typeof n.type !== "string") fail(`${which} argument of ${op} operation must have a string \`type\` property!`);
  }
  function checkRef(n, parent) {
    walk(n, (x) => {
      if (x.type !== "ref") return;
      const t = typeof x.ref === "string" ? S.idx.get(x.ref) : null;
      if (!t) fail(`Invalid ref '${x.ref}'`); // unverified message
      if (parent && isDescendant(parent, t)) fail(`'${x.ref}' contains '${parent.id}', so an instance of it can't be placed there`); // unverified
      if (x.descendants !== undefined) {
        const dt = t.type === "variants" ? (resolveVariantChild(t, x.variant) || t) : t;
        x.descendants = normalizeDescendants(dt, x.ref, x.descendants);
      }
    });
  }
  function resolveParent(path, verb) {
    if (ROOT.includes(path)) return S.doc;
    const r = lookup(path);
    if (!r) fail(`Can't find parent node '${path}'!`);
    if (r.instance) fail(`Cannot ${verb} '${path}': it is inside the instance '${r.instance.id}'`); // unverified
    return r.node;
  }
  function placeable(n, parent) {
    if (parent === S.doc && n.type !== "page") fail(`'${n.type}' can't go into the document root: only pages can. Pass a page id.`); // unverified
    if (parent !== S.doc && n.type === "page") fail("A page can only go into the document root (`document`)."); // unverified
  }
  function addChild(parent, n, index) {
    if (!Array.isArray(parent.children)) parent.children = [];
    const list = parent.children;
    const at = typeof index === "number" && index >= 0 && index < list.length ? index : list.length;
    list.splice(at, 0, n);
    indexTree(n, parent);
  }
  function removeNode(n) {
    const p = S.parent.get(n);
    const list = p && kids(p);
    if (list) list.splice(list.indexOf(n), 1);
    unindexTree(n);
    return p;
  }

  // ---- instances: Pen's Pce, the same model as render/tree.py ------------------------------------
  // Inside one instance a node's key is its own id; crossing into a nested instance prefixes that
  // instance's key ("inner/leaf"); nodes the instance itself inserts (its `children`, replacing
  // overrides) are keyed by their own id. Outer overrides reach into nested instances.
  const OVERRIDE_SKIP = new Set(["ref", "descendants", "id", "type", "slot", "reusable", "children", "variant"]);
  const lastReplaced = (path, leaf) => { const i = path.lastIndexOf("/"); return i === -1 ? leaf : path.slice(0, i + 1) + leaf; }; // Pen's _yne
  function childKey(parentKey, parentBoundary, m) {
    const g = typeof m.d.id === "string" ? m.d.id : "";
    if (parentKey === null || !m.clone) return g;
    return parentBoundary ? `${parentKey}/${g}` : lastReplaced(parentKey, g);
  }
  // internal node: {d: properties without children, c: children or null, clone, boundary}
  function ibuild(n, stack) {
    if (n.type === "ref") return iinstance(n, stack);
    const { children, ...d } = n;
    return { d: plain(d), c: Array.isArray(children) ? ibuildAll(children, stack) : null, clone: false, boundary: false };
  }
  const ibuildAll = (list, stack) => list.filter(isObj).map((c) => ibuild(c, stack));
  const icopy = (u) => ({ d: plain(u.d), c: u.c && u.c.map(icopy), clone: true, boundary: u.boundary });
  function iinstance(ref, stack) {
    const t = target(ref);
    if (!t || stack.includes(t)) {  // missing or cyclic: the ref as stored, without contents
      const { children, ...d } = ref;
      return { d: plain(d), c: null, clone: false, boundary: true, src: ref };
    }
    const root = icopy(ibuild(t, [...stack, t]));
    root.clone = false;
    root.boundary = true;
    root.src = ref;
    delete root.d.reusable;
    root.d.id = ref.id;
    for (const k of Object.keys(ref)) if (!OVERRIDE_SKIP.has(k)) root.d[k] = plain(ref[k]);
    if ("children" in ref) root.c = Array.isArray(ref.children) ? ibuildAll(ref.children, stack) : [];
    if (isObj(ref.descendants)) ioverride(root, null, new Map(Object.entries(ref.descendants)), stack);
    return root;
  }
  function ioverride(u, key, pending, stack) {
    if (key !== null && pending.has(key)) {
      const e = pending.get(key);
      pending.delete(key);
      if (isObj(e)) {
        if ("type" in e) {
          const rep = ibuild(e, stack);
          Object.assign(u, { d: rep.d, c: rep.c, clone: false, boundary: rep.boundary, src: rep.src });
          return;
        }
        for (const k of Object.keys(e)) if (!OVERRIDE_SKIP.has(k)) u.d[k] = plain(e[k]);
        if ("children" in e) u.c = Array.isArray(e.children) ? ibuildAll(e.children, stack) : [];
      }
    }
    for (const m of u.c || []) ioverride(m, childKey(key, u.boundary, m), pending, stack);
  }
  // instance -> plain subtree; the root keeps `id`, every other node gets `${id}/${key}` (layout ids)
  function expand(ref, id) {
    const emit = (u, key) => {
      const n = u.d;
      if (key !== null) n.id = `${id}/${key}`;
      if (u.c) n.children = u.c.map((m) => emit(m, childKey(key, u.boundary, m)));
      return n;
    };
    const out = emit(iinstance(ref, []), null);
    out.id = id;
    return out;
  }
  // What the instance shows at `r.key`, all overrides applied. Without resolveInstances an instance inside
  // it reads as Pen's serializeNode writes one: a ref to its prototype node (the node at the same key in
  // the outer prototype, Pen's Ice) carrying only the outer instance's overrides at and below that key.
  // unverified: Pen lists the properties it tracked as overridden; penx gives the stored override values.
  function overriddenView(r, resolve) {
    const id = r.instance.id;
    const desc = isObj(r.instance.descendants) ? r.instance.descendants : {};
    const t = target(r.instance);
    const asRef = (u, key) => {
      if (!u.clone) return u.src ? Object.assign(plain(u.src), { id: `${id}/${key}` }) : null;  // inserted by the instance
      const o = isObj(desc[key]) ? desc[key] : {};
      const out = { id: `${id}/${key}`, type: "ref", ref: t && t.type === "ref" ? `${t.id}/${key}` : key };
      for (const k of Object.keys(o)) if (!OVERRIDE_SKIP.has(k)) out[k] = plain(o[k]);
      if ("children" in o) out.children = plain(o.children);
      const below = Object.entries(desc).filter(([k]) => k.startsWith(`${key}/`));
      if (below.length) out.descendants = Object.fromEntries(below.map(([k, v]) => [k.slice(key.length + 1), plain(v)]));
      return out;
    };
    const emit = (u, key) => {
      if (!resolve && u.boundary) {
        const v = asRef(u, key);
        if (v) return v;
      }
      const n = u.d;
      n.id = `${id}/${key}`;
      if (u.c) n.children = u.c.map((m) => emit(m, childKey(key, u.boundary, m)));
      return n;
    };
    let hit = null;
    const find = (u, key) => {
      if (key === r.key) hit = emit(u, key);
      for (const m of u.c || []) if (!hit) find(m, childKey(key, u.boundary, m));
    };
    find(iinstance(r.instance, []), null);
    if (hit) return hit;
    const o = desc[r.key];  // not reached by the walk
    if (isObj(o) && typeof o.type === "string") return plain(o);
    return Object.assign(plain(r.node), isObj(o) ? plain(o) : {});
  }

  // ---- reading -------------------------------------------------------------------------------------
  function nodeTheme(node, base) {
    const out = base ? { ...base } : {};
    if (isObj(node && node.theme)) {
      for (const [k, v] of Object.entries(node.theme)) if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  function variableValue(name, theme, seen) {
    const v = isObj(S.doc.variables) ? S.doc.variables[name] : undefined;
    if (!isObj(v) || (seen && seen.has(name))) return undefined;
    let val = v.value;
    if (Array.isArray(val)) {
      const themes = isObj(S.doc.themes) ? S.doc.themes : {};
      const want = { ...Object.fromEntries(Object.entries(themes).map(([k, vals]) => [k, vals[0]])), ...(theme || {}) };
      val = undefined;
      for (let i = v.value.length - 1; i >= 0; i--) {
        const e = v.value[i];
        if (!isObj(e.theme) || Object.entries(e.theme).every(([k, x]) => want[k] === x)) { val = e.value; break; }
      }
    }
    if (typeof val === "string" && val.startsWith("$")) {
      const next = new Set(seen);
      next.add(name);
      return variableValue(val.slice(1), theme, next);
    }
    return val;
  }
  function resolveVars(v, key, theme) {
    if (typeof v === "string" && v.startsWith("$") && key !== "content") {
      const r = variableValue(v.slice(1), theme);
      return r === undefined ? v : r;
    }
    if (Array.isArray(v)) return v.map((x) => resolveVars(x, undefined, theme));
    if (isObj(v)) {
      const t = nodeTheme(v, theme);
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "children" ? x : resolveVars(x, k, t)]));
    }
    return v;
  }
  function serialize(n, depth, opts) {
    let out = n.type === "ref" && opts.resolveInstances ? expand(n, n.id) : plain(n);
    const trim = (x, d, theme) => {
      if (!isObj(x)) return x;
      const t = nodeTheme(x, theme);
      if (opts.resolveVariables) Object.assign(x, resolveVars(Object.fromEntries(Object.entries(x).filter(([k]) => k !== "children")), undefined, t));
      if (opts.resolveInstances && Array.isArray(x.children)) {
        x.children = x.children.map((c) => (c.type === "ref" ? expand(c, c.id) : c));
      }
      if (Array.isArray(x.children)) {
        if (depth !== undefined && d >= depth) x.children = x.children.length ? "..." : [];
        else x.children.forEach((c) => trim(c, d + 1, t));
      }
      return x;
    };
    return trim(out, 0, {});
  }
  // ---- layout: Pen's scene-graph pass `Jz` (Gz fit sizes, Kz fill sizes, qz positions) -------------
  // Built fresh from the document whenever a bounds-reading operation runs, so nodes changed earlier in
  // the same snippet are laid out too. Instances are laid out as their expanded subtree (ids are
  // instance paths). Sizing: 0 fixed, 2 fit_content, 3 fill_container; direction 0 horizontal, 1 vertical.
  // unverified: text is measured with the Worker's OffscreenCanvas and the fonts installed on this machine
  // (Pen measures with Skia and the font files it downloads), so text sizes are close, not equal.
  const SIZING_RE = /^(\w+)(?:\((-?[\d.]+)\))?$/;
  const JUSTIFY = { start: 0, center: 1, space_between: 2, space_around: 3, end: 4 };
  const ALIGN = { start: 0, center: 1, end: 2 };
  let measurer = null;
  // Pen's fallback fonts for characters the primary font lacks, in the order its paragraphs try them (`jqt`
  // in Pen 2.0.0's editor bundle). Pen downloads them; penx measures with the ones installed here, and a
  // missing one falls through to the next (unverified against Pen where that changes the font).
  const FALLBACK_FONTS = [
    "Noto Sans", "Noto Sans Armenian", "Noto Sans Georgian", "Noto Sans Hebrew", "Noto Sans Arabic",
    "Noto Sans Syriac", "Noto Sans Thaana", "Noto Emoji", "Noto Sans Symbols", "Noto Sans Symbols 2",
    "Noto Sans Math", "Noto Sans Ethiopic", "Noto Sans Tifinagh", "Noto Sans Adlam", "Noto Sans Vai",
    "Noto Sans Devanagari", "Noto Sans Bengali", "Noto Sans Gurmukhi", "Noto Sans Gujarati", "Noto Sans Oriya",
    "Noto Sans Tamil", "Noto Sans Telugu", "Noto Sans Kannada", "Noto Sans Malayalam", "Noto Sans Sinhala",
    "Noto Sans Ol Chiki", "Noto Sans Meetei Mayek", "Noto Serif Tibetan", "Noto Sans Hanifi Rohingya",
    "Noto Sans Thai", "Noto Sans Lao", "Noto Sans Khmer", "Noto Sans Myanmar", "Noto Sans Chakma",
    "Noto Sans Tai Viet", "Noto Sans Javanese", "Noto Sans Balinese", "Noto Sans Sundanese", "Noto Sans Cherokee",
    "Noto Sans Canadian Aboriginal", "Noto Sans JP", "Noto Sans SC", "Noto Sans TC", "Noto Sans KR",
    "Noto Sans Mongolian", "Noto Sans Yi", "Noto Sans Lisu"
  ].map((n) => `"${n}"`).join(", ");
  let graphemeSeg = null;
  const CJK_RE = /[\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
  const TRAIL_PUNCT_RE = /^[.,!?;:)\]}"'’”…]+/;
  function lnum(v, theme) {
    const r = resolveVars(v, undefined, theme);
    return typeof r === "number" && Number.isFinite(r) ? r : undefined;
  }
  function sizingOf(v, dflt, theme) {  // IZ / H4
    if (typeof v === "string" && v.startsWith("$")) v = variableValue(v.slice(1), theme);
    if (typeof v === "number" && Number.isFinite(v)) return [0, v];
    if (typeof v !== "string") return dflt;
    const m = SIZING_RE.exec(v);
    if (!m) return [2, 0];
    const fb = m[2] ? Number(m[2]) || 0 : 0;
    return m[1] === "fill_container" ? [3, fb] : m[1] === "fit_content" ? [2, fb] : [2, 0];
  }
  function paddingOf(v, theme) {
    v = resolveVars(v, undefined, theme);
    if (typeof v === "number") return [v, v, v, v];
    if (Array.isArray(v) && (v.length === 2 || v.length === 4)) {
      const p = v.map((x) => (typeof x === "number" ? x : 0));
      return [p[0], p[1], p[2 % p.length], p[3 % p.length]];
    }
    return [0, 0, 0, 0];
  }
  function fontWeight(w, theme) {
    w = resolveVars(w, undefined, theme);
    if (w === "bold") return 700;
    const n = typeof w === "number" ? w : Number(w);
    return Number.isFinite(n) && n > 0 ? n : 400;
  }
  function textString(raw) {
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) return raw.map((r) => (isObj(r) && typeof r.content === "string" ? r.content : "")).join("");
    return "";
  }
  function graphemes(s) {
    if (typeof Intl !== "undefined" && Intl.Segmenter) {
      graphemeSeg ??= new Intl.Segmenter("und", { granularity: "grapheme" });
      return Array.from(graphemeSeg.segment(s), (x) => x.segment);
    }
    return Array.from(s);
  }
  function lineTokens(para) {
    const tokens = [];
    let buf = "";
    const chars = graphemes(para);
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (/\s/.test(ch)) {
        if (buf) { tokens.push(buf); buf = ""; }
        tokens.push(ch);
      } else if (CJK_RE.test(ch)) {
        if (buf) { tokens.push(buf); buf = ""; }
        let unit = ch;
        while (i + 1 < chars.length && TRAIL_PUNCT_RE.test(chars[i + 1])) {
          i += 1;
          unit += chars[i];
        }
        tokens.push(unit);
      } else {
        buf += ch;
      }
    }
    if (buf) tokens.push(buf);
    return tokens;
  }
  function measureText(t, width, theme) {
    measurer ??= new OffscreenCanvas(1, 1).getContext("2d");
    const g = measurer;
    const fam = String(resolveVars(t.fontFamily, undefined, theme) ?? "Inter").replace(/"/g, "");
    const size = lnum(t.fontSize, theme) ?? 14;
    const font = (px) => `${resolveVars(t.fontStyle, undefined, theme) === "italic" ? "italic " : ""}${
      fontWeight(t.fontWeight, theme)} ${px}px "${fam}", ${FALLBACK_FONTS}, sans-serif`;
    const lh = lnum(t.lineHeight, theme) ?? 0;
    // The primary font's line box. Canvas metrics come in whole pixels; measured at 1000px they are exact enough
    // (Inter at 18px: 21.78, not 21), as Pen's are.
    g.font = font(1000);
    const probe = g.measureText("Hg");
    const lineH = lh > 0 ? Math.round(lh * size) : (probe.fontBoundingBoxAscent + probe.fontBoundingBoxDescent) * size / 1000;
    g.font = font(size);
    try { g.letterSpacing = `${lnum(t.letterSpacing, theme) ?? 0}px`; } catch {}
    const content = textString(t.content).replace(/\r\n/g, "\n").replace(/\n+$/, "");
    let lines = 0, widest = 0;
    for (const para of content.split("\n")) {
      if (width == null) { lines += 1; widest = Math.max(widest, g.measureText(para).width); continue; }
      let line = "";
      for (const word of lineTokens(para)) {
        if (line && g.measureText((line + word).trimEnd()).width > width) {
          lines += 1;
          widest = Math.max(widest, g.measureText(line.trimEnd()).width);
          line = "";
          if (/^\s+$/.test(word)) continue;
        }
        // a word wider than the box breaks between graphemes wherever it starts its line
        if (!line && g.measureText(word.trimEnd()).width > width && word.length > 1) {
          for (const ch of graphemes(word)) {
            const cnext = line + ch;
            if (line && g.measureText(cnext.trimEnd()).width > width) {
              lines += 1;
              widest = Math.max(widest, g.measureText(line.trimEnd()).width);
              line = ch;
            } else {
              line = cnext;
            }
          }
        } else {
          line += word;
        }
      }
      lines += 1; widest = Math.max(widest, g.measureText(line.trimEnd()).width);
    }
    return { w: Math.ceil(widest), h: Math.ceil(lines * lineH) };
  }
  function lbuild(j, parent, parentTheme) {
    const node = j.type === "ref" ? expand(j, j.id) : j;
    const type = node.type;
    const theme = nodeTheme(node, parentTheme);
    const L = { id: node.id, type, j: node, parent, theme, children: [], dir: undefined, gap: 0, pad: [0, 0, 0, 0],
                justify: 0, align: 0, sizing: [0, 0], w: 0, h: 0,
                x: lnum(node.x, theme) ?? 0, y: lnum(node.y, theme) ?? 0,
                rotation: -((lnum(node.rotation, theme) ?? 0) * Math.PI) / 180,
                flipX: resolveVars(node.flipX, undefined, theme) === true,
                flipY: resolveVars(node.flipY, undefined, theme) === true,
                enabled: resolveVars(node.enabled, undefined, theme) !== false,
                position: node.layoutPosition === "absolute" ? 1 : 0 };
    if (type === "page") L.x = L.y = 0;
    const dflt = type === "frame" ? [2, 0] : [0, 0];
    const hs = sizingOf(node.width, dflt, theme), vs = sizingOf(node.height, dflt, theme);
    L.sizing = [hs[0], vs[0]]; L.w = hs[1]; L.h = vs[1];
    if (type === "frame") {
      L.dir = node.layout === "none" ? undefined : node.layout === "vertical" ? 1 : 0;
      L.gap = lnum(node.gap, theme) ?? 0;
      L.pad = paddingOf(node.padding, theme);
      L.justify = JUSTIFY[node.justifyContent] ?? 0;
      L.align = ALIGN[node.alignItems] ?? 0;
    }
    if (type === "text") {
      L.growth = ["fixed-width", "fixed-width-height"].includes(node.textGrowth) ? node.textGrowth : "auto";
      if (L.growth === "auto") { const m = measureText(node, null, theme); L.w = m.w; L.h = m.h; L.sizing = [0, 0]; }
    }
    L.children = (kids(node) || []).map((c) => lbuild(c, L, theme));
    if (type === "group") groupFit(L);
    return L;
  }
  const affects = (L) => L.enabled && L.position === 0;
  function corners(L, w, h) {
    const c = Math.cos(L.rotation), s = Math.sin(L.rotation);
    return [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => {
      if (L.flipX) x = -x;
      if (L.flipY) y = -y;
      return [x * c - y * s, x * s + y * c];
    });
  }
  function textHeight(L) {  // fixed-width text: its height follows the laid-out width
    if (L.type === "text" && L.growth === "fixed-width") L.h = measureText(L.j, L.w, L.theme).h;
  }
  function tlb(L) {  // getTransformedLocalBounds
    textHeight(L);
    const pts = corners(L, L.w, L.h);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const minX = L.x + Math.min(...xs), minY = L.y + Math.min(...ys);
    return { minX, minY, maxX: L.x + Math.max(...xs), maxY: L.y + Math.max(...ys),
             x: minX, y: minY, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  }
  const outer = (L) => { const b = tlb(L); return [b.width, b.height]; };
  const inner = (L) => { textHeight(L); return [L.w - (L.pad[1] + L.pad[3]), L.h - (L.pad[0] + L.pad[2])]; };
  function groupFit(L) {  // a group is the union of its children
    const bs = L.children.filter((c) => c.enabled).map(tlb);
    if (!bs.length) return;
    L.w = Math.max(...bs.map((b) => b.maxX)) - Math.min(0, ...bs.map((b) => b.minX));
    L.h = Math.max(...bs.map((b) => b.maxY)) - Math.min(0, ...bs.map((b) => b.minY));
  }
  function commitSize(L, t, v) {
    if (L.type === "group") {  // scales its children (group layoutCommitSize)
      const cur = outer(L)[t];
      if (Math.abs(cur - v) < 1e-9) return;
      const f = cur === 0 ? 0 : v / cur;
      for (const c of L.children) {
        const b = tlb(c);
        if (t === 0) { c.w = b.width * f || 1e-6; c.x = b.minX * f; } else { c.h = b.height * f || 1e-6; c.y = b.minY * f; }
      }
      groupFit(L);
      return;
    }
    if (t === 0) L.w = v; else L.h = v;
  }
  function commitPosition(L, px, py) {  // layoutPositionToLocalPosition
    const b = tlb(L);
    L.x = px - b.minX + L.x;
    L.y = py - b.minY + L.y;
  }
  function Gz(e, t) {
    for (const c of e.children) Gz(c, t);
    if (e.dir === undefined || e.sizing[t] !== 2) return;
    let n = 0, r = 0;
    for (const c of e.children) {
      if (!affects(c) || c.sizing[t] === 3) continue;
      r += 1;
      const a = outer(c)[t];
      n = e.dir === t ? n + a : Math.max(n, a);
    }
    if (r === 0) return;  // layoutInheritedSize: an instance keeps its component's size (expanded copy)
    if (e.dir === t) n += e.gap * (r - 1);
    commitSize(e, t, t === 0 ? n + e.pad[1] + e.pad[3] : n + e.pad[0] + e.pad[2]);
  }
  function Kz(e, t) {
    if (e.dir !== undefined) {
      const n = inner(e);
      let r = 0, i = 0;
      if (e.dir === t) {
        let a = 0;
        for (const c of e.children) if (affects(c)) { a += 1; if (c.sizing[t] === 3) i += 1; else n[t] -= outer(c)[t]; }
        n[t] -= Math.max(0, a - 1) * e.gap;
        r = i === 0 ? 0 : n[t] / i;
      } else r = n[t];
      r = Math.max(1, r);
      for (const c of e.children) if (affects(c) && c.sizing[t] === 3) commitSize(c, t, r);
    }
    for (const c of e.children) Kz(c, t);
  }
  function qz(e) {
    if (e.dir !== undefined && e.children.length) {
      const t = e.dir, n = t === 1 ? 0 : 1, r = [e.pad[3], e.pad[0]], i = inner(e), a = [i[0], i[1]];
      let o = 0;
      for (const c of e.children) { if (!affects(c)) continue; o += 1; const s = outer(c); a[0] -= s[0]; a[1] -= s[1]; }
      let s = e.gap;
      if (o > 0) {
        switch (e.justify) {
          case 4: r[t] += a[t] - s * (o - 1); break;
          case 1: r[t] += (a[t] - s * (o - 1)) / 2; break;
          case 2: s = o > 1 ? a[t] / (o - 1) : 0; break;
          case 3: s = a[t] / o; r[t] += s / 2; break;
        }
      }
      for (const c of e.children) {
        if (!affects(c)) continue;
        const p = [r[0], r[1]], sz = outer(c);
        if (e.align === 2) p[n] += i[n] - sz[n];
        else if (e.align === 1) p[n] += (i[n] - sz[n]) / 2;
        commitPosition(c, p[0], p[1]);
        r[t] += sz[t] + s;
      }
    }
    for (const c of e.children) qz(c);
  }
  function worldMatrix(L) {
    const m = [];
    for (let a = L; a && a.type !== "page"; a = a.parent) m.unshift(a);
    let M = [1, 0, 0, 1, 0, 0];
    for (const a of m) {
      const c = Math.cos(a.rotation), s = Math.sin(a.rotation), fx = a.flipX ? -1 : 1, fy = a.flipY ? -1 : 1;
      const local = [c * fx, s * fx, -s * fy, c * fy, a.x, a.y];
      M = [M[0] * local[0] + M[2] * local[1], M[1] * local[0] + M[3] * local[1],
           M[0] * local[2] + M[2] * local[3], M[1] * local[2] + M[3] * local[3],
           M[0] * local[4] + M[2] * local[5] + M[4], M[1] * local[4] + M[3] * local[5] + M[5]];
    }
    return M;
  }
  function worldBounds(L) {
    if (L.type === "page") {
      const bs = L.children.filter((c) => c.enabled).map(worldBounds).filter(Boolean);
      if (!bs.length) return null;
      return { minX: Math.min(...bs.map((b) => b.minX)), minY: Math.min(...bs.map((b) => b.minY)),
               maxX: Math.max(...bs.map((b) => b.maxX)), maxY: Math.max(...bs.map((b) => b.maxY)) };
    }
    textHeight(L);
    const M = worldMatrix(L);
    const pts = [[0, 0], [L.w, 0], [0, L.h], [L.w, L.h]].map(([x, y]) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]]);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  }
  function layout() {  // -> {roots, byId}; byId keys are ids, expanded instance contents `inst/child/...`
    const roots = (S.doc.children || []).filter(isObj).map((p) => lbuild(p, null, {}));
    const byId = new Map();
    const index = (L) => { if (typeof L.id === "string" && !byId.has(L.id)) byId.set(L.id, L); L.children.forEach(index); };
    for (const r of roots) { Gz(r, 0); Kz(r, 0); Gz(r, 1); Kz(r, 1); qz(r); index(r); }
    return { roots, byId };
  }
  // the laid-out node a `lookup` result stands for
  function lnode(lay, r) {
    return lay.byId.get(r.instance ? `${r.instance.id}/${r.key}` : r.node.id) || null;
  }
  function n9(L) {  // ctx.bounds (transformed local bounds) and ctx.problems (clipping by the parent)
    const b = tlb(L);
    const out = { bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, problems: undefined };
    const p = L.parent;
    if (p && L.type !== "page" && p.type !== "page" && L.enabled) {
      const t = worldBounds(p), i = worldBounds(L), a = 0.01;
      const inside = t.minX - a <= i.minX && t.minY - a <= i.minY && t.maxX + a >= i.maxX && t.maxY + a >= i.maxY;
      if (!inside) {
        const overlaps = t.maxX > i.minX && t.maxY > i.minY && t.minX < i.maxX && t.minY < i.maxY;
        out.problems = overlaps ? "partially clipped" : "fully clipped";
      }
    }
    return out;
  }
  // for the Python exporter: position, transformed local bounds and world bounds of every laid-out node
  function layoutBoxes() {
    const out = {};
    const add = (L) => {
      if (typeof L.id === "string" && !(L.id in out)) {
        const b = tlb(L), w = L.type === "page" ? null : worldBounds(L);
        out[L.id] = { x: L.x, y: L.y, width: L.w, height: L.h,
                      local: [b.minX, b.minY, b.maxX, b.maxY], world: w && [w.minX, w.minY, w.maxX, w.maxY] };
      }
      L.children.forEach(add);
    };
    layout().roots.forEach(add);
    return out;
  }
  function visitNodes(value, fn, parentCtx, index, out, page, L) {
    let descend = Array.isArray(value.children);
    const info = L ? n9(L) : null;
    const num = (v) => (typeof v === "number" ? v : 0);
    const ctx = {
      node: value, page, parentCtx,
      depth: parentCtx === undefined ? 0 : parentCtx.depth + 1,
      index,
      // unverified fallback (no laid-out counterpart, e.g. an override penx can't place): the stored numbers
      bounds: info ? info.bounds : { x: num(value.x), y: num(value.y), width: num(value.width), height: num(value.height) },
      problems: info ? info.problems : undefined,
      skipChildren() { descend = false; },
    };
    const collected = fn(value, ctx);
    if (collected !== undefined) out.push(collected);
    if (descend) value.children.forEach((c, i) => visitNodes(c, fn, ctx, i, out, page, L ? L.children[i] : undefined));
  }

  // ---- API ----------------------------------------------------------------------------------------
  const API = {
    Insert(parent, data) {
      if (typeof parent !== "string") fail("First argument of Insert operation must be a string!");
      checkNodeData("Insert", data, "Second");
      const n = plain(data);
      recordReplacedIds(n);
      freshIds(n, new Map());
      noteReplaced();
      const p = resolveParent(parent, "insert into");
      placeable(n, p);
      checkRef(n, p === S.doc ? null : p);
      addChild(p, n);
      named(n);
      return n.id;
    },
    Copy(path, parent, data) {
      if (typeof path !== "string") fail("First argument of Copy operation must be a string!");
      if (typeof parent !== "string") fail("Second argument of Copy operation must be a string!");
      if (data != null && !isObj(data)) fail("Third argument of Copy operation must be an object if provided!"); // unverified tail
      const src = real(path, "copy");
      if (!src) fail(`Can't find node '${path}'!`);
      const p = resolveParent(parent, "copy into");
      const extra = plain(data || {});
      let n;
      if (src.reusable && !isDescendant(p, src)) {
        n = { type: "ref", ref: src.id };
        for (const k of ["name", "x", "y"]) if (src[k] !== undefined) n[k] = plain(src[k]);
        n.id = newId();
        if (extra.descendants !== undefined) n.descendants = normalizeDescendants(src, src.id, extra.descendants);
      } else {
        const map = new Map();
        n = plain(src);
        delete n.reusable;
        const originals = new Map();
        walk(src, (x) => { if (typeof x.id === "string") originals.set(x.id, x); });
        freshIds(n, map);
        // components inside the copy become instances of the originals (copyNode / ensurePrototypeReusability)
        const linkComponents = (x) => {
          for (let i = 0; i < (kids(x) || []).length; i++) {
            const c = x.children[i];
            const old = [...map.entries()].find(([, v]) => v === c.id)?.[0];
            if (c.reusable && old) {
              const ref = { type: "ref", ref: old, id: c.id };
              for (const k of ["name", "x", "y"]) if (c[k] !== undefined) ref[k] = c[k];
              x.children[i] = ref;
            } else linkComponents(c);
          }
        };
        linkComponents(n);
        if (isObj(extra.descendants)) {
          for (const [k, v] of Object.entries(extra.descendants)) {
            const f = lookupIn(src, k);
            const copy = f && map.get(f.id);
            let hit = null;
            walk(n, (x) => { if (x.id === copy) hit = x; });
            if (!hit) fail(`There is no '${k}' under '${path}'!`);
            Object.assign(hit, plain(v));
          }
        }
      }
      delete extra.descendants;
      delete extra.id;
      Object.assign(n, extra);
      placeable(n, p);
      checkRef(n, p === S.doc ? null : p);
      addChild(p, n);
      named(n);
      return n.id;
    },
    Update(path, data) {
      if (typeof path !== "string") fail("First argument of Update operation must be a string!");
      if (!isObj(data)) fail("Second argument of Update operation must be an object with node properties to update!");
      if ("type" in data || "ref" in data) fail("Update can't change a node's 'type' or 'ref'. Use Replace to swap the node.");
      if ("children" in data) fail("Update can't change a node's `children`. Use Insert, Move, Delete or Replace."); // unverified
      const r = lookup(path);
      if (!r) fail(`Node '${path}' not found!`);
      const d = plain(data);
      delete d.id;
      if (r.instance) {
        const inst = r.instance;
        if (!isObj(inst.descendants)) inst.descendants = {};
        inst.descendants[r.key] = Object.assign(isObj(inst.descendants[r.key]) ? inst.descendants[r.key] : {}, d);
        return;
      }
      const n = r.node;
      for (const [k, v] of Object.entries(d)) {
        if (k === "descendants" && n.type === "ref") {
          const merged = isObj(n.descendants) ? n.descendants : {};
          for (const [dk, dv] of Object.entries(normalizeDescendants(target(n), n.ref, v) || {})) {
            merged[dk] = isObj(dv) && typeof dv.type === "string" ? dv : Object.assign(isObj(merged[dk]) ? merged[dk] : {}, dv);
          }
          n.descendants = merged;
        } else if (v === null) delete n[k]; // unverified: null clears the property
        else n[k] = v;
      }
    },
    Replace(path, data) {
      if (typeof path !== "string") fail("First argument of Replace operation must be a string!");
      checkNodeData("Replace", data, "Second");
      const r = lookup(path);
      if (!r) fail(`Node '${path}' not found!`);
      const n = plain(data);
      recordReplacedIds(n);
      freshIds(n, new Map());
      noteReplaced();
      if (r.instance) {
        if (!isObj(r.instance.descendants)) r.instance.descendants = {};
        r.instance.descendants[r.key] = n;
        named(n);
        return n.id;
      }
      const old = r.node;
      const p = S.parent.get(old);
      placeable(n, p);
      const at = kids(p).indexOf(old);
      walk(n, (x) => { if (x.type === "ref" && S.idx.get(x.ref) && isDescendant(S.idx.get(x.ref), old)) fail(`'${x.ref}' is removed by this Replace, so the replacement can't refer to it`); });
      removeNode(old);
      checkRef(n, p === S.doc ? null : p);
      addChild(p, n, at);
      named(n);
      return n.id;
    },
    Move(path, parent, index) {
      if (typeof path !== "string") fail("First argument of Move operation must be a string!");
      if (parent != null && typeof parent !== "string") fail("Second argument of Move operation must be a string if provided!");
      if (index != null && typeof index !== "number") fail("Third argument of Move operation must be a number if provided!");
      const p = typeof parent === "string" ? resolveParent(parent, "move into") : undefined;
      const r = lookup(path);
      if (!r) fail(`No such node to move with id '${path}'!`);
      if (r.instance) fail(`Cannot move descendants of instances! ('${path}')`); // unverified
      const n = r.node;
      const dest = p || S.parent.get(n);
      if (dest !== S.doc && isDescendant(dest, n)) fail(`Can't move '${path}' into itself`); // unverified
      placeable(n, dest);
      removeNode(n);
      addChild(dest, n, typeof index === "number" && index >= 0 ? index : undefined);
    },
    Delete(path) {
      if (typeof path !== "string") fail("First argument of Delete operation must be a string!");
      const r = lookup(path);
      if (!r) { S.warnings.push(`Delete skipped: node '${path}' does not exist.`); return; }
      if (r.instance) fail(`Cannot delete descendants of instances! ('${path}' is under '${r.instance.id}', an instance of '${r.instance.ref}')`);
      const n = r.node;
      const gone = new Set();
      walk(n, (x) => { if (typeof x.id === "string") gone.add(x.id); });
      const detached = [];
      for (const x of S.idx.values()) {
        if (x.type === "ref" && gone.has(x.ref) && !isDescendant(x, n)) detached.push(x);
      }
      const names = new Set();
      for (const x of detached) {
        const t = target(x);
        names.add(`'${(t && t.name) || x.ref}'`);
        const p = S.parent.get(x);
        const at = kids(p).indexOf(x);
        const copy = freshIds(expand(x, x.id), new Map());
        copy.id = x.id;
        removeNode(x);
        addChild(p, copy, at);
      }
      if (detached.length) S.warnings.push(`Deleting '${path}' turned ${detached.length} instances of ${[...names].join(", ")} elsewhere into plain copies. That's expected when the user asked to delete the components. Otherwise move them before deleting their page or frame, so the instances stay linked.`);
      const p = removeNode(n);
      if (n.type === "page" && p === S.doc && !(S.doc.children || []).some((c) => c.type === "page")) {
        addChild(S.doc, { type: "page", id: S.idx.has("page") ? newId() : "page", name: "Page 1", children: [] });
      }
    },
    SetVariables(variables, replace) {
      if (!isObj(variables)) fail("First argument of SetVariables operation must be an object mapping variable names to their definitions!");
      if (replace != null && typeof replace !== "boolean") fail("Second argument of SetVariables operation must be a boolean if provided!");
      const doc = S.doc;
      const next = replace ? {} : (isObj(doc.variables) ? doc.variables : {});
      const themes = isObj(doc.themes) ? doc.themes : {};
      for (const [name, def] of Object.entries(variables)) {
        if (name.startsWith("$")) fail(`Variable name '${name}' must not begin with '$'`); // unverified
        if (!isObj(def) || typeof def.type !== "string" || !("value" in def)) fail(`Variable '${name}' must be an object with a \`type\` and a \`value\``); // unverified
        if (!["color", "number", "string", "boolean"].includes(def.type)) fail(`Variable '${name}' has unknown type '${def.type}'`); // unverified
        if (Array.isArray(def.value)) {
          for (const e of def.value) {
            if (!isObj(e) || !("value" in e)) fail(`Variable '${name}': themed values are {value, theme} objects`); // unverified
            for (const [axis, v] of Object.entries(isObj(e.theme) ? e.theme : {})) {
              if (!Array.isArray(themes[axis])) themes[axis] = [];
              if (!themes[axis].includes(v)) themes[axis].push(v);
            }
          }
        }
        next[name] = plain(def);
      }
      doc.variables = next;
      if (Object.keys(themes).length) doc.themes = themes;
    },
    GetVariables() {
      const out = { variables: plain(S.doc.variables || {}) };
      if (isObj(S.doc.themes)) out.themes = plain(S.doc.themes);
      return out;
    },
    Pages() {
      return (S.doc.children || []).filter((p) => p.type === "page").map((p) => ({ id: p.id, name: p.name }));
    },
    Get(...args) {
      let tgt, options, fn;
      for (const a of args) {
        if (typeof a === "function") fn = a;
        else if (typeof a === "string") tgt = a;
        else if (typeof a === "object" && a !== null) options = a;
      }
      if (fn === undefined && (tgt === undefined || ROOT.includes(tgt))) {
        throw new Error("Reading the whole document without a visitor would return everything! Pass a visitor to collect only what you need (e.g. Get(n => n.name)), or target a specific node.");
      }
      const o = options || {};
      if (o.depth != null && (typeof o.depth !== "number" || o.depth < 0)) fail("`depth` option of Get must be a non-negative number if provided!");
      for (const k of ["resolveVariables", "resolveInstances", "includePathGeometry"]) {
        if (o[k] != null && typeof o[k] !== "boolean") fail(`\`${k}\` option of Get must be a boolean if provided!`);
      }
      let nodes, pages, laid;
      const lay = fn === undefined ? null : layout();
      if (tgt === undefined || ROOT.includes(tgt)) {
        nodes = (S.doc.children || []).map((p) => serialize(p, o.depth, o));
        pages = (S.doc.children || []).map((p) => p.id);
        laid = lay && (S.doc.children || []).map((p) => lay.byId.get(p.id));
      } else {
        const r = lookup(tgt);
        if (!r) fail(`Can't find node '${tgt}'!`);
        const view = r.instance ? Object.assign(overriddenView(r, o.resolveInstances === true), { id: tgt }) : r.node;
        nodes = [serialize(view, o.depth, o)];
        const pg = pageOf(r.instance || r.node);
        pages = [pg ? pg.id : ""];
        laid = lay && [lnode(lay, r)];
      }
      if (fn === undefined) return nodes[0];
      const out = [];
      nodes.forEach((n, i) => visitNodes(n, fn, undefined, i, out, pages[i], laid[i] || undefined));
      return out;
    },
    Print(...values) {
      S.printed.push(values.map((v) => (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)))).join(" "));
    },
    FindEmptySpace(nodeId, input) {
      if (typeof nodeId !== "string") fail("First argument of FindEmptySpace must be the id of a page to search, or of a node to place next to: FindEmptySpace(pageId, {width, height})!");
      if (!isObj(input)) fail("Second argument of FindEmptySpace must be an object with width and height properties!");
      const { width, height, padding, direction } = input;
      if (typeof width !== "number") fail("`width` property of FindEmptySpace must be a number!");
      if (typeof height !== "number") fail("`height` property of FindEmptySpace must be a number!");
      if (padding != null && typeof padding !== "number") fail("`padding` property of FindEmptySpace must be a number if provided!");
      if (direction != null && !["top", "right", "bottom", "left"].includes(direction)) fail("`direction` property of FindEmptySpace must be one of 'top', 'right', 'bottom', or 'left' if provided!");
      const r = ROOT.includes(nodeId) ? null : lookup(nodeId);
      const lay = r && layout();
      const e = r && lnode(lay, r);
      if (!e) fail(`Failed to find a node with id ${nodeId}`);
      const pad = padding ?? 0, dir = direction ?? "right";
      // findEmptySpaceOnCanvas: start at the page's content (or the node), then step past every sibling
      // the candidate box overlaps, visiting them in the search direction's order
      const push = (c, t) => {
        if (dir === "top") c.y = Math.min(c.y, t.minY - pad - c.h);
        else if (dir === "right") c.x = Math.max(c.x, t.maxX + pad);
        else if (dir === "bottom") c.y = Math.max(c.y, t.maxY + pad);
        else c.x = Math.min(c.x, t.minX - pad - c.w);
      };
      const o = e.type === "page" ? worldBounds(e) : tlb(e);
      const s = e.type === "page" ? e : e.parent;
      if (!o) return { x: 0, y: 0, parentId: s.id };
      const c = { x: o.minX, y: o.minY, w: width, h: height };
      push(c, o);
      const order = { top: (a, b) => b.minY - a.minY, right: (a, b) => a.minX - b.minX,
                      bottom: (a, b) => a.minY - b.minY, left: (a, b) => b.minX - a.minX }[dir];
      const others = s.children.filter((x) => x !== e).map(tlb).sort(order);
      for (const t of others) {
        if (c.x < t.maxX && c.x + c.w > t.minX && c.y < t.maxY && c.y + c.h > t.minY) push(c, t);
      }
      return { x: c.x, y: c.y, parentId: s.id };
    },
    // handleTakeScreenshot / handleExport: Pen's argument checks and messages; an empty page is skipped with
    // a warning (`n1(page)` is its children). The Python side draws and writes the files, and replaces the
    // marker this leaves in the print output with Pen's `Exported <path>` lines, in snippet order.
    TakeScreenshot(nodeIds) {
      const ids = typeof nodeIds === "string" ? [nodeIds] : nodeIds;
      if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string")) fail("First argument of TakeScreenshot operation must be a non-empty array of node id strings!");
      const found = ids.map((id) => {
        const r = lookup(id);
        if (!r) fail(`Failed to find a node with id ${id}`);
        return [id, r.node];
      });
      for (const [id, n] of found) {
        if (n.type === "page" && !(kids(n) || []).length) { S.warnings.push(`Page '${n.id}' is empty, so it has no screenshot.`); continue; }
        S.shots.push({ id, doc: structuredClone(S.doc), layout: layoutBoxes() });  // the document and layout as they are now
      }
    },
    Export(nodeIds, format, outputPath, options) {
      if (!Array.isArray(nodeIds) || nodeIds.length === 0 || nodeIds.some((x) => typeof x !== "string")) fail("First argument of Export operation must be a non-empty array of node id strings!");
      if (typeof format !== "string" || !EXPORT_FORMATS.includes(format)) fail(`Second argument of Export operation must be one of ${EXPORT_FORMATS.join(", ")}!`);
      if (typeof outputPath !== "string" || outputPath.length === 0) fail("Third argument of Export operation must be a non-empty output path string!");
      if (options != null && typeof options !== "object") fail("Fourth argument of Export operation must be an options object if provided!");
      const o = options ?? {};
      if (o.scale != null && (typeof o.scale !== "number" || o.scale <= 0)) fail("`scale` option of Export must be a positive number if provided!");
      if (o.quality != null && typeof o.quality !== "number") fail("`quality` option of Export must be a number if provided!");
      for (const k of ["includeHtmlScaffold", "includeLayerNames", "includeLayerIds"]) if (o[k] != null && typeof o[k] !== "boolean") fail(`\`${k}\` option of Export must be a boolean if provided!`);
      const nodes = [];
      for (const path of nodeIds) {
        const r = lookup(path);
        if (!r) fail(`Failed to find a node with id ${path}`);
        if (r.node.type === "page" && !(kids(r.node) || []).length) S.warnings.push(`Page '${r.node.id}' is empty, so it was not exported.`);
        else nodes.push({ path, id: r.node.id });
      }
      if (!nodes.length) return;
      const opts = {};
      for (const k of ["scale", "quality", "includeHtmlScaffold", "includeLayerNames", "includeLayerIds"]) if (o[k] != null) opts[k] = o[k];
      S.printed.push({ penxExport: S.exports.length });
      // unverified: Pen exports while the snippet runs; penx keeps the document and its layout of this moment
      S.exports.push({ nodes, format, outputPath, options: opts, doc: structuredClone(S.doc), layout: layoutBoxes() });
    },
    Generate() {
      fail("Generate isn't available here. Don't call Generate again. Create or edit the image files next to the .pen file with your own tools and apply them as image fills with a relative url, or use placeholders.");
    },
  };
  function lookupIn(scope, key) {
    let cur = scope, f = null;
    for (const seg of key.split("/")) {
      f = findIn(cur, seg);
      if (!f) return null;
      cur = f;
    }
    return f;
  }

  // ---- errors ----------------------------------------------------------------------------------------
  function sourceLine(stack) {
    const m = /<anonymous>:(\d+):(\d+)/.exec(stack || "");
    if (!m) return undefined;
    const line = S.source.split("\n")[Number(m[1]) - 1];
    return line === undefined ? undefined : line.trim();
  }
  for (const [name, fn] of Object.entries(API)) {
    self[name] = function (...args) {
      const stack = new Error().stack;
      try {
        return fn(...args);
      } catch (e) {
        if (!e || !e.penxReported) {
          const text = `- \`${sourceLine(stack) ?? "<unknown>"}\`: ${String(e)}`;
          if (S.errors[S.errors.length - 1] !== text) S.errors.push(text);
          S.failed = true;
          try { e.penxReported = true; } catch {}
        }
        throw e;
      }
    };
  }
  self.document = "document";
  self.root = "root";
  const BASE = new Set(Object.getOwnPropertyNames(self));

  // The globals as they were before the last successful snippet, so Python can take that snippet back when
  // its own part of the call (validation, screenshots, exports) fails: then no new global survives either.
  let LAST = null;
  function snapshot() {
    const names = new Set(Object.getOwnPropertyNames(self));
    const values = new Map();
    for (const k of names) if (!BASE.has(k)) { try { values.set(k, self[k]); } catch {} }
    return { names, values };
  }
  function restore(state) {
    for (const k of Object.getOwnPropertyNames(self)) if (!state.names.has(k)) { try { delete self[k]; } catch {} }
    for (const [k, v] of state.values) { try { self[k] = v; } catch {} }
  }

  self.addEventListener("message", (ev) => {
    if (ev.data && ev.data.rollback) {
      if (LAST) restore(LAST);
      LAST = null;
      post({ nonce: ev.data.nonce, ok: true });
      return;
    }
    const { nonce, doc, source } = ev.data;
    S = { doc, source, idx: new Map(), parent: new Map(), taken: new Set(), printed: [], created: [], replaced: [],
          shots: [], exports: [], warnings: [], errors: [], failed: false };
    for (const p of doc.children || []) indexTree(p, doc);
    const before = snapshot();
    try {
      (0, eval)(source);
    } catch (e) {
      if (!e || !e.penxReported) {
        let text = e && typeof e.message === "string" ? `${e.name}: ${e.message}` : String(e);
        const line = e && sourceLine(e.stack);
        if (line) text += `\n  at: \`${line}\``;
        S.errors.push(text);
      }
      S.failed = true;
    }
    if (S.failed) restore(before);  // also values the snippet reassigned before it failed
    LAST = S.failed ? null : before;
    const globals = {};
    for (const k of Object.getOwnPropertyNames(self)) {
      if (BASE.has(k) || !IDENT.test(k)) continue;
      try {
        const j = JSON.stringify(self[k]);
        if (j !== undefined) globals[k] = JSON.parse(j);
      } catch {}
    }
    post({
      nonce, ok: !S.failed, doc: S.failed ? null : S.doc, errors: S.errors, warnings: S.warnings,
      printed: S.printed, created: S.created, replaced: S.replaced.map(([a, b]) => [a, b]),
      shots: S.failed ? [] : S.shots, exports: S.failed ? [] : S.exports, globals,
    });
    S = null;
  });
})();
