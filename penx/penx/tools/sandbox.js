// penx `execute` runtime. Runs inside a dedicated Worker (no DOM; the page's CSP blocks every network
// request) and implements the API of Pen's execute.md on the plain JSON document.
//
// Ported from Pen 2.0.0 `node_modules/@ha/headless/dist/preview-process.mjs` (snapshot
// extracted-snapshot.zip): the API prelude `sVe` (Get argument parsing, visitor contexts, Print, globals
// export), the root aliases `r9`, argument checks and messages of handleInsert/Copy/Update/Move/Delete/
// SetVariables/FindEmptySpace/Get, path lookup `y9` (id, then unique name, then page-name hint), and the
// error line format `- \`<source line>\`: <error>`.
// Pen runs these on its scene graph with a layout engine; penx has neither, so:
// - unverified: `ctx.bounds` comes from stored numbers (x/y default 0; non-numeric sizes are estimated from
//   children) and `ctx.problems` is never set;
// - unverified: FindEmptySpace places next to the stored bounds of the page's top-level nodes;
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
  const HTML_FORMATS = ["html-css"];
  const IMAGE_FORMATS = ["png"];
  const ALL_FORMATS = ["png", "jpeg", "webp", "pdf", "svg", "html-tailwind", "html-css"];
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
  const target = (ref) => (typeof ref.ref === "string" ? S.idx.get(ref.ref) || null : null);
  // -> null | {node} | {node, instance, key}: `node` is the stored node, or the component node an instance shows.
  function lookup(path) {
    const segs = path.split("/");
    let cur = null, instance = null;
    const keyParts = [];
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
        if (cur.type === "ref" && instance === null) instance = cur;
        if (instance) keyParts.push(found.id);
      }
      cur = found;
    }
    return instance ? { node: cur, instance, key: keyParts.join("/") } : { node: cur };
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
        let cur = component, parts = [];
        for (const seg of k.split("/")) {
          const f = findIn(cur, seg);
          if (!f) fail(`There is no '${k}' under '${ref}'!`);
          parts.push(f.id);
          cur = f.type === "ref" ? target(f) || f : f;
        }
        key = parts.join("/");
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
      if (x.descendants !== undefined) x.descendants = normalizeDescendants(t, x.ref, x.descendants);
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

  // instance -> plain subtree (descendant overrides applied, ids prefixed with the instance path)
  function expand(ref, prefix, seen = new Set()) {
    const t = target(ref);
    if (!t || seen.has(t)) return plain(ref);
    const out = plain(t);
    delete out.reusable;
    for (const [k, v] of Object.entries(ref)) {
      if (!["ref", "descendants", "id", "type", "reusable", "children"].includes(k)) out[k] = plain(v);
    }
    out.id = prefix;
    const overrides = isObj(ref.descendants) ? ref.descendants : {};
    const visit = (n, path) => {
      for (let i = 0; i < (kids(n) || []).length; i++) {
        let c = n.children[i];
        const p = path ? `${path}/${c.id}` : c.id;
        const o = overrides[p];
        if (isObj(o)) {
          if (typeof o.type === "string") c = n.children[i] = plain(o);
          else Object.assign(c, plain(o));
        }
        const full = `${prefix}/${p}`;
        if (c.type === "ref") {
          const inner = expand(c, full, new Set([...seen, t]));
          n.children[i] = inner;
        } else {
          c.id = full;
          visit(c, p);
        }
      }
    };
    visit(out, "");
    return out;
  }
  function overriddenView(r) {
    const o = isObj(r.instance.descendants) ? r.instance.descendants[r.key] : undefined;
    if (isObj(o) && typeof o.type === "string") return plain(o);
    const n = plain(r.node);
    if (isObj(o)) Object.assign(n, plain(o));
    return n;
  }

  // ---- reading -------------------------------------------------------------------------------------
  function variableValue(name) {
    const v = isObj(S.doc.variables) ? S.doc.variables[name] : undefined;
    if (!isObj(v)) return undefined;
    if (!Array.isArray(v.value)) return v.value;
    // default theme: first value of each axis (unverified for per-node themes)
    const themes = isObj(S.doc.themes) ? S.doc.themes : {};
    const want = Object.fromEntries(Object.entries(themes).map(([k, vals]) => [k, vals[0]]));
    for (let i = v.value.length - 1; i >= 0; i--) {
      const e = v.value[i];
      if (!isObj(e.theme) || Object.entries(e.theme).every(([k, x]) => want[k] === x)) return e.value;
    }
    return undefined;
  }
  function resolveVars(v, key) {
    if (typeof v === "string" && v.startsWith("$") && key !== "content") {
      const r = variableValue(v.slice(1));
      return r === undefined ? v : r;
    }
    if (Array.isArray(v)) return v.map((x) => resolveVars(x));
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "children" ? x : resolveVars(x, k)]));
    return v;
  }
  function serialize(n, depth, opts) {
    let out = n.type === "ref" && opts.resolveInstances ? expand(n, n.id) : plain(n);
    const trim = (x, d) => {
      if (!isObj(x)) return x;
      if (opts.resolveVariables) Object.assign(x, resolveVars(Object.fromEntries(Object.entries(x).filter(([k]) => k !== "children"))));
      if (opts.resolveInstances && Array.isArray(x.children)) {
        x.children = x.children.map((c) => (c.type === "ref" ? expand(c, c.id) : c));
      }
      if (Array.isArray(x.children)) {
        if (depth !== undefined && d >= depth) x.children = x.children.length ? "..." : [];
        else x.children.forEach((c) => trim(c, d + 1));
      }
      return x;
    };
    return trim(out, 0);
  }
  function extent(n) {
    const num = (v) => (typeof v === "number" ? v : null);
    let w = num(n.width), h = num(n.height);
    if (w !== null && h !== null) return { w, h };
    const cs = (kids(n) || []).filter((c) => c.enabled !== false).map(extent);
    const pad = Array.isArray(n.padding) ? n.padding : [n.padding, n.padding];
    const py = (num(pad[0]) || 0) * 2, px = (num(pad[1] ?? pad[0]) || 0) * 2;
    const gap = num(n.gap) || 0;
    const layout = n.type === "frame" ? n.layout || "horizontal" : "none";
    const sum = (a) => a.reduce((s, x) => s + x, 0) + gap * Math.max(0, a.length - 1);
    if (w === null) w = layout === "horizontal" ? sum(cs.map((c) => c.w)) + px : Math.max(0, ...cs.map((c) => c.w)) + px;
    if (h === null) h = layout === "vertical" ? sum(cs.map((c) => c.h)) + py : Math.max(0, ...cs.map((c) => c.h)) + py;
    return { w, h };
  }
  function bounds(n) {
    const e = extent(n);
    return { x: typeof n.x === "number" ? n.x : 0, y: typeof n.y === "number" ? n.y : 0, width: e.w, height: e.h };
  }
  function visitNodes(value, fn, parentCtx, index, out, page) {
    let descend = Array.isArray(value.children);
    const ctx = {
      node: value, page, parentCtx,
      depth: parentCtx === undefined ? 0 : parentCtx.depth + 1,
      index, bounds: bounds(value), problems: undefined,
      skipChildren() { descend = false; },
    };
    const collected = fn(value, ctx);
    if (collected !== undefined) out.push(collected);
    if (descend) value.children.forEach((c, i) => visitNodes(c, fn, ctx, i, out, page));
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
      let nodes, pages;
      if (tgt === undefined || ROOT.includes(tgt)) {
        nodes = (S.doc.children || []).map((p) => serialize(p, o.depth, o));
        pages = (S.doc.children || []).map((p) => p.id);
      } else {
        const r = lookup(tgt);
        if (!r) fail(`Can't find node '${tgt}'!`);
        const view = r.instance ? Object.assign(overriddenView(r), { id: tgt }) : r.node;
        nodes = [serialize(view, o.depth, o)];
        const pg = pageOf(r.instance || r.node);
        pages = [pg ? pg.id : ""];
      }
      if (fn === undefined) return nodes[0];
      const out = [];
      nodes.forEach((n, i) => visitNodes(n, fn, undefined, i, out, pages[i]));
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
      const n = ROOT.includes(nodeId) ? null : real(nodeId, "search around");
      if (!n) fail(`Failed to find a node with id ${nodeId}`);
      const pad = padding ?? 0, dir = direction ?? "right";
      const container = n.type === "page" ? n : S.parent.get(n);
      const others = (kids(container) || []).filter((c) => c.enabled !== false).map(bounds);
      const anchor = n.type === "page" ? null : bounds(n);
      if (!others.length) return { x: 0, y: 0, parentId: container.id };
      const box = anchor || others.reduce((a, b) => ({
        x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
        width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
        height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y),
      }));
      const hits = (x, y) => others.some((b) => x < b.x + b.width + pad && x + width + pad > b.x && y < b.y + b.height + pad && y + height + pad > b.y);
      let x, y;
      if (dir === "right") { x = box.x + box.width + pad; y = box.y; }
      else if (dir === "left") { x = box.x - pad - width; y = box.y; }
      else if (dir === "bottom") { x = box.x; y = box.y + box.height + pad; }
      else { x = box.x; y = box.y - pad - height; }
      for (let i = 0; i < 10000 && hits(x, y); i++) {
        if (dir === "right") x += 10; else if (dir === "left") x -= 10; else if (dir === "bottom") y += 10; else y -= 10;
      }
      return { x, y, parentId: container.id };
    },
    TakeScreenshot(nodeIds) {
      if (!Array.isArray(nodeIds) || nodeIds.some((x) => typeof x !== "string")) fail("First argument of TakeScreenshot must be an array of node ids!"); // unverified
      for (const id of nodeIds) if (!real(id, "screenshot")) fail(`Can't find node '${id}'!`);
      S.shots.push(...nodeIds);
    },
    Export(nodeIds, format, outputPath, options) {
      if (!Array.isArray(nodeIds) || nodeIds.some((x) => typeof x !== "string")) fail("First argument of Export must be an array of node ids!"); // unverified
      if (!ALL_FORMATS.includes(format)) fail(`Unknown export format '${format}'`); // unverified
      if (!HTML_FORMATS.includes(format) && !IMAGE_FORMATS.includes(format)) fail(`penx cannot export '${format}' (supported: ${[...IMAGE_FORMATS, ...HTML_FORMATS].join(", ")})`);
      if (typeof outputPath !== "string" || !outputPath) fail("Third argument of Export must be a non-empty output path!"); // unverified
      if (options != null && !isObj(options)) fail("Fourth argument of Export must be an options object if provided!"); // unverified
      if (HTML_FORMATS.includes(format) && nodeIds.length !== 1) fail("penx exports exactly one node or page per HTML file");
      for (const id of nodeIds) if (!real(id, "export")) fail(`Can't find node '${id}'!`);
      S.exports.push({ nodeIds: [...nodeIds], format, outputPath, options: plain(options || {}) });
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

  self.addEventListener("message", (ev) => {
    const { nonce, doc, source } = ev.data;
    S = { doc, source, idx: new Map(), parent: new Map(), taken: new Set(), printed: [], created: [], replaced: [],
          shots: [], exports: [], warnings: [], errors: [], failed: false };
    for (const p of doc.children || []) indexTree(p, doc);
    const before = new Set(Object.getOwnPropertyNames(self));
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
    if (S.failed) {
      for (const k of Object.getOwnPropertyNames(self)) if (!before.has(k)) { try { delete self[k]; } catch {} }
    }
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
      shots: S.shots, exports: S.exports, globals,
    });
    S = null;
  });
})();
