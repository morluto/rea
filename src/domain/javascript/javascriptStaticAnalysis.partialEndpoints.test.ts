import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const endpoints = (source: string) =>
  analyzeJavaScriptStaticSource(source).endpoints.map((endpoint) => ({
    kind: endpoint.kind,
    value: endpoint.value,
    mechanism: endpoint.mechanism,
    resolution: endpoint.resolution,
  }));

const expectedNetworkEndpoint = (
  value: string,
  mechanism: string,
  resolution: "partial" | undefined,
) => ({ kind: "network", value, mechanism, resolution });

it.each(["window.Request", "globalThis.Request", "self.Request"])(
  "resolves an inline literal URL from the built-in %s constructor",
  (constructor) => {
    expect(
      endpoints(`fetch(new ${constructor}("/api/chat", { method: "POST" }));`),
    ).toEqual([expectedNetworkEndpoint("/api/chat", "call:fetch", undefined)]);
  },
);

it.each(["globalThis.fetch", "self.fetch", "fetch?."])(
  "resolves an inline Request URL passed to %s",
  (callee) => {
    expect(endpoints(`${callee}(new Request(\`/api/chat\`));`)).toEqual([
      expectedNetworkEndpoint(
        "/api/chat",
        `call:${callee.replace("?.", "")}`,
        undefined,
      ),
    ]);
  },
);

it.each([
  [
    "const Request = custom;",
    'fetch(new Request("/api/chat"));',
    'new Request("/api/chat")',
  ],
  [
    "Request = custom;",
    'fetch(new Request("/api/chat"));',
    'new Request("/api/chat")',
  ],
  [
    "globalThis.Request = custom;",
    'fetch(new Request("/api/chat"));',
    'new Request("/api/chat")',
  ],
  [
    "const window = custom;",
    'fetch(new window.Request("/api/chat"));',
    'new window.Request("/api/chat")',
  ],
  ["", "fetch(new Request(target));", "new Request(target)"],
  ["", "fetch(new Request(...urls));", "new Request(...urls)"],
])(
  "retains an unproven Request target: %s %s",
  (prefix, source, expression) => {
    expect(endpoints(prefix + source)).toEqual([
      expect.objectContaining({ value: expression, resolution: "partial" }),
    ]);
  },
);

it("resolves unchanged lexical strings and object properties", () => {
  expect(
    endpoints(`
        const target = "/items";
        const config = { url: "/accounts" };
        fetch(target);
        fetch("/direct");
        fetch(config.url);
      `),
  ).toEqual([
    expectedNetworkEndpoint("/items", "call:fetch", undefined),
    expectedNetworkEndpoint("/direct", "call:fetch", undefined),
    expectedNetworkEndpoint("/accounts", "call:fetch", undefined),
  ]);
});

it("resolves unchanged URL objects and aliases using URL serialization", () => {
  expect(
    endpoints(`
        const socket = new URL("HTTPS://EXAMPLE.COM:443");
        const alias = socket;
        const relative = new URL("/items", "https://api.example.test/base");
        fetch(alias);
        fetch(relative);
      `),
  ).toEqual([
    expectedNetworkEndpoint("https://example.com/", "call:fetch", undefined),
    expectedNetworkEndpoint(
      "https://api.example.test/items",
      "call:fetch",
      undefined,
    ),
  ]);
});

it("keeps an interpolated request expression verbatim", () => {
  expect(
    endpoints("fetch(`https://${hosts['a@b']}/items/${id}`);"),
  ).toContainEqual(
    expectedNetworkEndpoint(
      "`https://${hosts['a@b']}/items/${id}`",
      "call:fetch",
      "partial",
    ),
  );
});

it("keeps writes to a config property partial instead of resolving its initializer", () => {
  expect(
    endpoints(`
        const config = { url: "https://old.example.test" };
        config.url = "https://new.example.test";
        fetch(config.url);
      `),
  ).toContainEqual(
    expectedNetworkEndpoint("config.url", "call:fetch", "partial"),
  );
});

it("keeps a reassigned endpoint binding partial", () => {
  expect(
    endpoints(`
        let endpoint = "https://old.example.test";
        endpoint = "https://new.example.test";
        fetch(endpoint);
      `),
  ).toContainEqual(
    expectedNetworkEndpoint("endpoint", "call:fetch", "partial"),
  );
});

it("does not resolve an endpoint from a declaration after the request", () => {
  expect(
    endpoints(`
        fetch(endpoint);
        const endpoint = "https://api.example.test/items";
      `),
  ).toEqual([expectedNetworkEndpoint("endpoint", "call:fetch", "partial")]);
});

it("keeps URLSearchParams mutations partial", () => {
  expect(
    endpoints(`
        const socket = new URL("wss://old.example.test/socket");
        socket.searchParams.set("token", token);
        new WebSocket(socket);
      `),
  ).toContainEqual(
    expectedNetworkEndpoint("socket", "call:WebSocket", "partial"),
  );
});

it("resolves a URL object against a literal base", () => {
  expect(
    endpoints(`
        const socket = new URL("/socket", "wss://api.example.test");
        new WebSocket(socket);
      `),
  ).toEqual([
    expectedNetworkEndpoint(
      "wss://api.example.test/socket",
      "call:WebSocket",
      undefined,
    ),
  ]);
});

it("resolves an unchanged URL object's toString target", () => {
  expect(
    endpoints(`
        const socket = new URL("wss://api.example.test/socket");
        new WebSocket(socket.toString());
      `),
  ).toEqual([
    expectedNetworkEndpoint(
      "wss://api.example.test/socket",
      "call:WebSocket",
      undefined,
    ),
  ]);
});

// Coercing a URL object reads its conversion methods through URL.prototype
// and its prototype chain; an explicit toString() call reads one of them.
it.each([
  ["URL.prototype escapes", "configure(URL.prototype);", "socket.toString()"],
  [
    "Object.prototype escapes",
    "configure(Object.prototype);",
    "socket.toString()",
  ],
  [
    "URL.prototype's prototype link changes",
    "URL.prototype.__proto__ = proxy;",
    "socket",
  ],
])("keeps a URL object target partial after %s", (_, effect, target) => {
  expect(
    endpoints(`
        ${effect}
        const socket = new URL("wss://api.example.test/socket");
        new WebSocket(${target});
      `),
  ).toEqual([expectedNetworkEndpoint(target, "call:WebSocket", "partial")]);
});

it("keeps a URL object partial when its base is unresolved", () => {
  expect(
    endpoints(`
        const socket = new URL("/socket", apiOrigin);
        new WebSocket(socket);
      `),
  ).toContainEqual(
    expectedNetworkEndpoint("socket", "call:WebSocket", "partial"),
  );
});

it("keeps URL aliases partial after a member mutation", () => {
  expect(
    endpoints(`
        const socket = new URL("wss://old.example.test/socket");
        const alias = socket;
        alias.hostname = "new.example.test";
        fetch(socket);
      `),
  ).toContainEqual(expectedNetworkEndpoint("socket", "call:fetch", "partial"));
});

it("keeps an escaped URL object partial", () => {
  expect(
    endpoints(`
        const socket = new URL("wss://old.example.test/socket");
        configure(socket);
        new WebSocket(socket);
      `),
  ).toContainEqual(
    expectedNetworkEndpoint("socket", "call:WebSocket", "partial"),
  );
});

it("retains dynamic targets on known global fetch receivers", () => {
  expect(
    endpoints(`
        window.fetch(endpoint);
        globalThis.fetch(endpoint);
        self.fetch(endpoint);
      `),
  ).toEqual([
    expectedNetworkEndpoint("endpoint", "call:window.fetch", "partial"),
    expectedNetworkEndpoint("endpoint", "call:globalThis.fetch", "partial"),
    expectedNetworkEndpoint("endpoint", "call:self.fetch", "partial"),
  ]);
});

it("does not treat a locally bound fetch function as a network API", () => {
  expect(
    endpoints(`
        function fetch(key) { return records[key]; }
        fetch(key);
      `),
  ).toEqual([]);
});

it("keeps exact literal targets exact", () => {
  expect(endpoints('fetch("https://api.example.test/items");')).toEqual([
    expectedNetworkEndpoint(
      "https://api.example.test/items",
      "call:fetch",
      undefined,
    ),
  ]);
});

// A page resolves a scheme-relative target against its own base, which
// supplies only the scheme; special schemes read a backslash as a slash.
it("removes URL userinfo from absolute and scheme-relative targets alike", () => {
  expect(
    endpoints(`
        fetch("https://user:secret@api.example.test/items");
        new WebSocket("//user:secret@api.example.test/socket");
        navigator.sendBeacon("//user@api.example.test/beacon?id=1#part");
        new EventSource("/\\\\user:secret@api.example.test/events");
        fetch("/users/@me");
      `),
  ).toEqual([
    expectedNetworkEndpoint(
      "https://api.example.test/items",
      "call:fetch",
      undefined,
    ),
    expectedNetworkEndpoint(
      "//api.example.test/socket",
      "call:WebSocket",
      undefined,
    ),
    expectedNetworkEndpoint(
      "//api.example.test/beacon?id=1#part",
      "call:navigator.sendBeacon",
      undefined,
    ),
    expectedNetworkEndpoint(
      "//api.example.test/events",
      "call:EventSource",
      undefined,
    ),
    expectedNetworkEndpoint("/users/@me", "call:fetch", undefined),
  ]);
});

it("resolves inline Request constructor targets with literal URLs", () => {
  expect(
    endpoints(`
        fetch(new Request("/api/chat", { method: "POST" }));
        window.fetch(new Request("/api/window"));
      `),
  ).toEqual([
    expectedNetworkEndpoint("/api/chat", "call:fetch", undefined),
    expectedNetworkEndpoint("/api/window", "call:window.fetch", undefined),
  ]);
});

it("keeps Request calls without new partial", () => {
  expect(endpoints('fetch(Request("/api/stream"));')).toEqual([
    expectedNetworkEndpoint('Request("/api/stream")', "call:fetch", "partial"),
  ]);
});

it("resolves unchanged Request objects and aliases", () => {
  expect(
    endpoints(`
        const req = new Request("/api/chat", { method: "POST" });
        const alias = req;
        fetch(alias);
      `),
  ).toEqual([expectedNetworkEndpoint("/api/chat", "call:fetch", undefined)]);
});

it("keeps Request objects partial when called with toString", () => {
  expect(
    endpoints(`
        const req = new Request("/api/chat");
        fetch(req.toString());
      `),
  ).toEqual([
    expectedNetworkEndpoint("req.toString()", "call:fetch", "partial"),
  ]);
});

it("keeps Request targets partial on non-fetch network APIs", () => {
  expect(
    endpoints(`
        const socketReq = new Request("wss://host/socket");
        new WebSocket(new Request("wss://host/direct"));
        new WebSocket(socketReq);
        navigator.sendBeacon(new Request("https://api.example.test/beacon"));
      `),
  ).toEqual([
    expectedNetworkEndpoint(
      'new Request("wss://host/direct")',
      "call:WebSocket",
      "partial",
    ),
    expectedNetworkEndpoint("socketReq", "call:WebSocket", "partial"),
    expectedNetworkEndpoint(
      'new Request("https://api.example.test/beacon")',
      "call:navigator.sendBeacon",
      "partial",
    ),
  ]);
});

it("keeps Request objects partial when Request is locally shadowed", () => {
  expect(
    endpoints(`
        function test(Request) {
          fetch(new Request("/api/shadowed"));
        }
      `),
  ).toContainEqual(
    expectedNetworkEndpoint(
      'new Request("/api/shadowed")',
      "call:fetch",
      "partial",
    ),
  );
});
