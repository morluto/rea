import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

/** Known invalid Node request paths produce no request observation. */
const requestsFor = (body: string) =>
  analyzeJavaScriptSemantics(
    `import http from "node:http";\nimport https from "node:https";\nfunction f() { ${body}; }`,
  ).requestOperations;

it.each([
  [`http.request({ host: "h", path: "/a b" })`],
  [`http.request({ host: "h", path: " " })`],
  [`http.request({ host: "h", path: "\\u0000" })`],
  [`http.request({ host: "h", path: "\\t" })`],
  [`http.request({ host: "h", path: "\\n" })`],
  [`https.request({ host: "h", path: "/a b" })`],
  [`http.request("http://h/", { path: "/a b" })`],
] as const)("emits no request for an unescaped path: %s", (call) => {
  expect(requestsFor(call)).toEqual([]);
});

it.each([
  [`http.request({ host: "h", path: "/ok" })`],
  // Node reads an empty path as "not given" and falls back to `/`.
  [`http.request({ host: "h", path: "" })`],
  // An escaped space is what the refused literal should have been.
  [`http.request({ host: "h", path: "/a%20b" })`],
  // Latin-1 non-ASCII is inside the accepted range.
  [`http.request({ host: "h", path: "/aéb" })`],
  [`http.request({ host: "h" })`],
  // `fetch` reads a different member and validates no path.
  [`fetch("http://h/", { path: "/a b" })`],
  // A binding is not a literal, so this file leaves the answer to the runtime.
  [`const p = "/a b"; http.request({ host: "h", path: p })`],
] as const)("keeps the request for an accepted path: %s", (call) => {
  expect(requestsFor(call)).toHaveLength(1);
});

it.each([["/aĀb"], ["/a中b"], ["/a😀b"], ["/a\u2028b"]] as const)(
  "emits no request above Latin-1: %s",
  (path) => {
    // The accepted range ends at U+00FF; measured on Node 24.22.1, U+0100 and above throw
    // ERR_UNESCAPED_CHARACTERS.
    expect(
      requestsFor(`http.request({ host: "h", path: ${JSON.stringify(path)} })`),
    ).toEqual([]);
  },
);

it.each([["/a\u00ffb"], ["/a\u00a0b"], ["/a\u007fb"]] as const)(
  "keeps the request inside Latin-1: %s",
  (path) => {
    expect(
      requestsFor(`http.request({ host: "h", path: ${JSON.stringify(path)} })`),
    ).toHaveLength(1);
  },
);

it.each([
  // A spread after the options slot cannot move it, so the call still throws. Measured on
  // Node 24.22.1.
  [`const cbs = [() => {}]; http.request({ host: "h", path: "/a b" }, ...cbs)`],
  [
    `const cbs = [() => {}]; http.request("http://h/", { path: "/a b" }, ...cbs)`,
  ],
] as const)(
  "emits no request when a spread follows the options: %s",
  (call) => {
    expect(requestsFor(call)).toEqual([]);
  },
);

it("keeps the request when a spread precedes the options slot", () => {
  // Here the spread can supply the options itself, so the position is unresolved.
  const operations = analyzeJavaScriptSemantics(
    `import http from "node:http";\nfunction f() { const a = [{ host: "h" }]; http.request(...a, { path: "/a b" }); }`,
  ).requestOperations;
  expect(operations).toHaveLength(1);
});

it("keeps the request when a non-object first argument is the callback", () => {
  // `ClientRequest` reads the function as the callback and replaces options with defaults,
  // so the second object is never read. Measured on Node 24.22.1.
  const operations = analyzeJavaScriptSemantics(
    `import http from "node:http";\nfunction f() { http.request(() => {}, { path: "/a b" }); }`,
  ).requestOperations;
  expect(operations).toHaveLength(1);
});

it.each([
  [`http.request("http://h/x", { path: "/a b" })`],
  [`http.request(new URL("http://h/"), { path: "/a b" })`],
] as const)("still reads slot 1 for a proven url target: %s", (call) => {
  expect(requestsFor(call)).toEqual([]);
});

it("keeps the request when the URL constructor is replaced", () => {
  // `new URL()` is not a URL target once `URL` is not the global, so slot 0 is the callback
  // and the second object is never read. Measured on Node 24.22.1.
  const operations = analyzeJavaScriptSemantics(
    `import http from "node:http";\nconst URL = Function;\nfunction f() { http.request(new URL(), { path: "/a b" }); }`,
  ).requestOperations;
  expect(operations).toHaveLength(1);
});

it("still reads slot 1 for the genuine URL constructor", () => {
  expect(
    requestsFor(`http.request(new URL("http://h/"), { path: "/a b" })`),
  ).toEqual([]);
});

it.each([
  // `Object.assign` runs an earlier getter before it copies `path`, so the getter's write is
  // the value Node validates. Measured on Node 24.22.1.
  [
    `http.request({ get agent() { this.path = "/ok"; return undefined; }, path: "/a b" })`,
  ],
] as const)(
  "keeps the request when a getter rewrites the path first: %s",
  (call) => {
    expect(requestsFor(call)).toHaveLength(1);
  },
);

it("emits no request when the getter enumerates after the path", () => {
  // The invalid value was already copied, so the getter cannot rescue it.
  expect(
    requestsFor(
      `http.request({ path: "/a b", get agent() { this.path = "/ok"; } })`,
    ),
  ).toEqual([]);
});

it.each([
  // An object-literal spread contributes its own data keys, so no getter runs and the invalid
  // path is what Node copies. Measured on Node 24.22.1.
  [`http.request({ ...{ host: "h" }, path: "/a b" })`],
  [`http.request({ ...{ path: "/a b" }, host: "h" })`],
  [`http.request({ ...{}, path: "/a b" })`],
] as const)(
  "emits no request through a statically inert spread: %s",
  (call) => {
    expect(requestsFor(call)).toEqual([]);
  },
);

it.each([
  // A getter inside the spread still runs during the copy.
  [`http.request({ ...{ get x() {} }, path: "/a b" })`],
  [`http.request({ get x() { this.path = "/ok"; }, path: "/a b" })`],
] as const)(
  "keeps the request when a getter may rewrite the path: %s",
  (call) => {
    expect(requestsFor(call)).toHaveLength(1);
  },
);

it("keeps the position a spread gave a redefined key", () => {
  // `agent` keeps the position the spread gave it, so the getter that redefines it still runs
  // before `path` is copied and rewrites the value. Measured on Node 24.22.1.
  expect(
    requestsFor(
      `http.request({ ...{ agent: null, path: "/a b" }, get agent() { this.path = "/ok"; return false; } })`,
    ),
  ).toHaveLength(1);
});

it.each([
  // A data entry replaces the descriptor, so the key is no longer a getter. Measured on Node
  // 24.22.1.
  [
    `http.request({ get agent() { this.path = "/ok"; }, path: "/a b", agent: null })`,
  ],
] as const)(
  "emits no request when a data property clears the getter: %s",
  (call) => {
    expect(requestsFor(call)).toEqual([]);
  },
);

it.each([
  // A setter merges with the getter instead of replacing it.
  [
    `http.request({ get agent() { this.path = "/ok"; }, path: "/a b", set agent(_) {} })`,
  ],
  [
    `http.request({ set agent(_) {}, get agent() { this.path = "/ok"; }, path: "/a b" })`,
  ],
] as const)("keeps the request when a setter joins the getter: %s", (call) => {
  expect(requestsFor(call)).toHaveLength(1);
});

/**
 * An unknown computed key sits somewhere in the literal, and a getter after it runs at
 * that place. Measured on Node 24.22.1,
 * `const key = "agent"; http.request({ [key]: null, path: "/a b", get agent() { this.path = "/ok"; return undefined; } })`
 * constructs a request with `/ok`, so the ordering is uncertain rather than the key
 * absent, and the operation is kept.
 */
it("keeps the request when a computed key could hold the getter's position", () => {
  const [request] = requestsFor(
    `const key = "agent"; http.request({ [key]: null, path: "/a b", get agent() { this.path = "/ok"; return undefined; } })`,
  );
  expect(request).toBeDefined();
});

/**
 * A `__proto__` entry in a spread source creates no own enumerable key, so the spread
 * contributes no member for it and an outer getter stays in place. Measured on Node
 * 24.22.1, `http.request({ get __proto__() { this.path = "/ok"; }, path: "/a b", ...{ __proto__: null } })`
 * invokes that getter while copying options and constructs a request with `/ok`.
 */
it("keeps the outer getter when a spread carries a prototype setter", () => {
  const [request] = requestsFor(
    `http.request({ get __proto__() { this.path = "/ok"; }, path: "/a b", ...{ __proto__: null } })`,
  );
  expect(request).toBeDefined();
});

it.each([
  `const __proto__ = null; http.request({ get __proto__() { this.path = "/ok"; }, path: "/a b", __proto__ })`,
  `http.request({ get marker() { this.path = "/ok"; }, path: "/a b", marker() {} })`,
  `http.request({ get marker() { this.path = "/ok"; }, path: "/a b", ...{ set marker(_) {} } })`,
])(
  "drops a request after data replaces a path-rewriting getter: %s",
  (call) => {
    expect(requestsFor(call)).toEqual([]);
  },
);

it.each([
  `http.request({ get __proto__() { this.path = "/ok"; }, path: "/a b", __proto__: null })`,
  `http.request({ get marker() { this.path = "/ok"; }, path: "/a b", ...{ other: 1 } })`,
])(
  "keeps a request when the rewriting getter remains effective: %s",
  (call) => {
    expect(requestsFor(call)).toHaveLength(1);
  },
);

it.each([
  `http.request({ path: "/a b", get href() { this.path = "/ok"; return ""; } })`,
  `http.request({ href: "http://h/", path: "/a b", get protocol() { this.path = "/ok"; return "http:"; } })`,
  `http.request({ href: "http://h/", protocol: "http:", path: "/a b", get auth() { this.path = "/ok"; return null; } })`,
])("keeps requests whose URL probe can rewrite the path: %s", (call) => {
  expect(requestsFor(call)).toHaveLength(1);
});

it.each([
  `http.request({ href: "http://h/", protocol: "http:" }, { path: "/a b" })`,
  `http.request({ href: "http://h/", protocol: "http:" }, { method: "BAD METHOD" })`,
  `http.request({ ...{ get x() { this.path = "/ok"; }, x: null }, path: "/a b" })`,
  `http.request({ ...{ x: null, get x() { this.path = "/ok"; }, x() {} }, path: "/a b" })`,
  `http.request({ path: "/a b", get z() { this.path = "/ok"; } })`,
])(
  "drops requests when the effective copied options are invalid: %s",
  (call) => {
    expect(requestsFor(call)).toEqual([]);
  },
);

it.each([
  `http.request({ href: "http://h/", protocol: "http:" }, { path: "/ok" })`,
  `http.request({ href: "http://h/", protocol: "http:" }, { method: "GET" })`,
  `http.request({ path: "/a b", get 0() { this.path = "/ok"; } })`,
  `eval("globalThis.URL = Function"); http.request(new URL(), { path: "/a b" })`,
  `eval("globalThis.URL = Function"); http.request(new URL(), { method: "BAD METHOD" })`,
  `Function("globalThis.URL = Function")(); http.request(new URL(), { path: "/a b" })`,
  `Object.defineProperty(Object.prototype, "href", { get() { this.path = "/ok"; return ""; } }); http.request({ path: "/a b" })`,
  `Object.defineProperty(Object.prototype, "href", { get() { this.path = "/ok"; return ""; } }); https.request({ __proto__: null, path: "/a b" })`,
])("keeps accepted or unresolved overloads and effects: %s", (call) => {
  expect(requestsFor(call)).toHaveLength(1);
});

it.each([
  `http.request(new URL("http://h/"), { path: "/a b" }); eval("globalThis.URL = Function")`,
  `http.request(new URL("http://h/"), { method: "BAD METHOD" }); eval("globalThis.URL = Function")`,
])(
  "orders later global effects only in a non-repeating activation: %s",
  (call) => {
    const imports = `import http from "node:http";\n`;
    expect(
      analyzeJavaScriptSemantics(imports + call).requestOperations,
    ).toEqual([]);
    // Another call can observe global effects from a previous activation.
    expect(requestsFor(call)).toHaveLength(1);
  },
);

it("retains refusal proof behind a null prototype", () => {
  expect(
    requestsFor(
      `Object.defineProperty(Object.prototype, "href", { get() { this.path = "/ok"; return ""; } }); http.request({ __proto__: null, path: "/a b" })`,
    ),
  ).toEqual([]);
});
