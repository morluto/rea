import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

const requestsFor = (call: string) =>
  analyzeJavaScriptSemantics(`function g(url, init, list) { ${call}; }`)
    .requestOperations.filter(({ kind }) => kind === "request")
    .map(({ method }) => method);

it.each([
  ["a URL with a user name", 'fetch("https://user@api.example.test/x")'],
  ["a URL with a password", 'fetch("https://:pw@api.example.test/x")'],
  [
    "a URL with a user name and surrounding spaces",
    'fetch(" https://user@api.example.test/x ")',
  ],
  ["a method that is not a token", 'fetch(url, { method: "G ET" })'],
  ["an empty method", 'fetch(url, { method: "" })'],
  ["the CONNECT method", 'fetch(url, { method: "CONNECT" })'],
  [
    "the CONNECT method without a prototype",
    'fetch(url, { __proto__: null, method: "CONNECT" })',
  ],
  ["a lowercase TRACE method", 'fetch(url, { method: "trace" })'],
  ["a mixed-case TRACK method", 'fetch(url, { method: "Track" })'],
  [
    "a body with the default GET method",
    'fetch("https://api.example.test/x", { body: "x" })',
  ],
  ["an empty body with GET", 'fetch(url, { method: "get", body: "" })'],
  ["a body with HEAD", 'fetch(url, { method: "head", body: 0 })'],
  ["an object body with GET", 'fetch(url, { method: "GET", body: {} })'],
  ["a header name with a space", 'fetch(url, { headers: { "a b": "1" } })'],
  ["an empty header name", 'fetch(url, { headers: { "": "1" } })'],
  ["a non-ASCII header name", 'fetch(url, { headers: { "x-é": "1" } })'],
  [
    "a WebSocket URL with a fragment",
    'new WebSocket("wss://chat.example.test/ws#a")',
  ],
  [
    "a WebSocket URL with an empty fragment",
    'new WebSocket("wss://chat.example.test/ws#")',
  ],
  ["a relative WebSocket URL with a fragment", 'new WebSocket("/ws#a")'],
  ["an ftp WebSocket URL", 'new WebSocket("ftp://chat.example.test/ws")'],
  ["a file WebSocket URL", 'new WebSocket("file:///ws")'],
  ["a subprotocol with a space", 'new WebSocket(url, "a b")'],
  ["an empty subprotocol", 'new WebSocket(url, "")'],
  ["a subprotocol with a slash", 'new WebSocket(url, "chat/v1")'],
  ["a repeated subprotocol", 'new WebSocket(url, ["chat", "chat"])'],
  [
    "an invalid subprotocol beside an unknown one",
    'new WebSocket(url, [list, "a b"])',
  ],
] as const)("emits no request for %s", (_name, call) => {
  expect(requestsFor(call)).toEqual([]);
});

it.each([
  ["a protocol-relative URL", "//user:secret@api.example.test/x"],
  [
    "a URL with mixed slashes after the scheme",
    "https:/\\user@api.example.test/x",
  ],
] as const)("emits no request for credentials in %s", (_name, url) => {
  expect(requestsFor(`fetch(${JSON.stringify(url)})`)).toEqual([]);
});

it.each([
  ["a backslash authority", String.raw`http:\\user@host/x`],
  ["a mixed-slash authority", String.raw`http:/\user@host/x`],
] as const)("excludes credential-bearing fetch with %s", (_name, url) => {
  expect(requestsFor(`fetch(${JSON.stringify(url)})`)).toEqual([]);
});

it.each([
  ["an unclosed fetch host", "fetch", "https://["],
  ["an invalid fetch host escape", "fetch", "http://%"],
  ["an unclosed WebSocket host", "WebSocket", "wss://["],
] as const)("excludes %s", (_name, method, url) => {
  const call = method === "fetch" ? "fetch" : "new WebSocket";
  expect(requestsFor(`${call}(${JSON.stringify(url)})`)).toEqual([]);
});

it("keeps a possibly relative same-scheme fetch and a valid slash authority", () => {
  expect(
    requestsFor(`fetch(${JSON.stringify(String.raw`http:\user@host/x`)})`),
  ).toEqual(["fetch"]);
  expect(
    requestsFor(`fetch(${JSON.stringify(String.raw`http:\\host/x`)})`),
  ).toEqual(["fetch"]);
});

it("leaves an unparseable non-special scheme outside the refusal", () => {
  expect(requestsFor('fetch("custom://[")')).toEqual(["fetch"]);
});

it.each([
  ["fetch", "httpſ://api.example/x"],
  ["WebSocket", "wſ://api.example/x"],
] as const)(
  "keeps a base-dependent %s URL with a non-ASCII scheme lookalike",
  (method, url) => {
    const call = method === "fetch" ? "fetch" : "new WebSocket";
    expect(requestsFor(`${call}(${JSON.stringify(url)})`)).toEqual([method]);
  },
);

it.each([
  ["fetch", "HTTPS://["],
  ["WebSocket", "WSS://["],
] as const)(
  "still excludes a malformed uppercase %s authority",
  (method, url) => {
    const call = method === "fetch" ? "fetch" : "new WebSocket";
    expect(requestsFor(`${call}(${JSON.stringify(url)})`)).toEqual([]);
  },
);

it.each([
  [
    "a method removed while the Request dictionary is read",
    'fetch(url, { get cache() { delete this.method; return "default"; }, method: "CONNECT" })',
    "fetch",
  ],
  [
    "a method removed by an inherited Request dictionary getter",
    'fetch(url, { __proto__: { get cache() { delete this.method; return "default"; } }, method: "CONNECT" })',
    "fetch",
  ],
  ["a plain fetch", 'fetch("https://api.example.test/x")', "fetch"],
  ["an extension method", 'fetch(url, { method: "M-SEARCH" })', "fetch"],
  ["a lowercase PATCH method", 'fetch(url, { method: "patch" })', "fetch"],
  ["a POST body", 'fetch(url, { method: "POST", body: "x" })', "fetch"],
  [
    "a null body with GET",
    'fetch(url, { method: "GET", body: null })',
    "fetch",
  ],
  [
    "an undefined body with GET",
    'fetch(url, { method: "GET", body: undefined })',
    "fetch",
  ],
  ["a body beside a Request input", 'fetch(init, { body: "x" })', "fetch"],
  ["a computed method", "fetch(url, { method: init })", "fetch"],
  ["a token header name", 'fetch(url, { headers: { "x-ok": "1" } })', "fetch"],
  ["empty credentials", 'fetch("http://:@api.example.test/x")', "fetch"],
  ["a relative fetch URL", 'fetch("/api/items")', "fetch"],
  [
    "a header record that iterates its own pairs",
    'fetch(url, { headers: { "a b": "x", *[Symbol.iterator]() { yield ["x-ok", "1"]; } } })',
    "fetch",
  ],
  [
    "a header record after a spread",
    'fetch(url, { headers: { ...init, "a b": "x" } })',
    "fetch",
  ],
  [
    "a same-scheme relative URL with an at sign",
    'fetch("http:user@api.example.test/x")',
    "fetch",
  ],
  [
    "a forbidden method after a spread",
    'fetch(...list, { method: "CONNECT" })',
    "fetch",
  ],
  [
    "a subprotocol after a spread",
    'new WebSocket(...list, "a b")',
    "WebSocket",
  ],
  ["a ws URL", 'new WebSocket("wss://chat.example.test/ws")', "WebSocket"],
  [
    "an http WebSocket URL",
    'new WebSocket("https://chat.example.test/ws")',
    "WebSocket",
  ],
  [
    "an uppercase scheme",
    'new WebSocket("WSS://chat.example.test/ws")',
    "WebSocket",
  ],
  ["a relative WebSocket URL", 'new WebSocket("/ws")', "WebSocket"],
  ["a token subprotocol", 'new WebSocket(url, "chat.v1")', "WebSocket"],
  ["a null subprotocol", "new WebSocket(url, null)", "WebSocket"],
  ["distinct subprotocols", 'new WebSocket(url, ["a", "b"])', "WebSocket"],
  ["an unknown subprotocol list", "new WebSocket(url, list)", "WebSocket"],
] as const)("keeps the request for %s", (_name, call, method) => {
  expect(requestsFor(call)).toEqual([method]);
});

it.each([
  ["mixed slashes", "/\\fixture-user@api.example.test/x"],
  ["an extra slash", "///fixture-user@api.example.test/x"],
  ["a file-base path", String.raw`//\fixture-user@api.example.test/x`],
] as const)("retains the fetch and response consumer for %s", (_name, url) => {
  const { requestOperations } = analyzeJavaScriptSemantics(`
    async function load() {
      const response = await fetch(${JSON.stringify(url)});
      return response.json();
    }
  `);
  expect(
    requestOperations.map(({ kind, method }) => ({ kind, method })),
  ).toEqual([
    { kind: "request", method: "fetch" },
    { kind: "response-consumer", method: "json" },
  ]);
});

it("keeps header enumeration with getters unknown across hosts", () => {
  expect(
    requestsFor(
      'fetch(url, { headers: { get x() { delete this["a b"]; return "1"; }, "a b": "1" } })',
    ),
  ).toEqual(["fetch"]);
});
