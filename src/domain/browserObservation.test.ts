import { describe, expect, it } from "vitest";
import { analyzeWebBundleInputSchema } from "./webBundleAnalysis.js";

import {
  browserObservationEndpointSchema,
  browserOriginSchema,
  recordedBrowserOriginSchema,
  recordedBrowserObservationEndpointSchema,
  browserUrlTargetIdentity,
  removeTransportCredentials,
  sanitizeEndpointCandidate,
  sanitizeBrowserUrl,
  inspectWebPageInputSchema,
} from "./browserObservation.js";
import { unknownTarget, urlTargetIdentitySchema } from "./targetIdentity.js";
import { webPageInspectionSchema } from "./browserObservationSchemas.js";
import { createWebPageInspection } from "../../tests/support/browser/webPageInspection.js";

describe("browser observation contracts", () => {
  it("preserves opaque page and worker target identities", () => {
    const input = inspectWebPageInputSchema.parse({
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: " page ",
      worker_target_ids: [" worker ", "worker"],
    });
    expect(input.target_id).toBe(" page ");
    expect(input.worker_target_ids).toEqual([" worker ", "worker"]);
  });
  it("rejects worker selection on page-only bundle analysis while accepting it for inspection", () => {
    const input = {
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "page",
      worker_target_ids: ["shared"],
      include_script_sources: true,
    };
    expect(inspectWebPageInputSchema.safeParse(input).success).toBe(true);
    expect(analyzeWebBundleInputSchema.safeParse(input).success).toBe(false);
    const { worker_target_ids: _workers, ...pageOnly } = input;
    expect(analyzeWebBundleInputSchema.safeParse(pageOnly).success).toBe(true);
  });
  it.each(["127.0.0.1", "[::1]"])(
    "preserves explicitly supplied default endpoint ports on %s",
    (host) => {
      const http = `http://${host}:80`;
      expect(browserObservationEndpointSchema.parse(http)).toEqual({
        transport: "http_discovery",
        url: http,
        recorded: http,
      });
      expect(recordedBrowserObservationEndpointSchema.parse(http)).toBe(http);
      const socket = `ws://${host}:80/devtools/browser/id`;
      expect(browserObservationEndpointSchema.parse(socket)).toEqual({
        transport: "browser_websocket",
        url: socket,
        recorded: `ws://${host}:80/devtools/browser/[REDACTED]`,
      });
      for (const value of [
        `http://${host}`,
        `ws://${host}/devtools/browser/id`,
        "http://192.0.2.1:80",
      ])
        expect(
          browserObservationEndpointSchema.safeParse(value).success,
          value,
        ).toBe(false);
    },
  );
  it("normalizes exact HTTP origins without accepting broader URL scopes", () => {
    expect(browserOriginSchema.parse("https://Example.COM:443")).toBe(
      "https://example.com",
    );
    expect(browserOriginSchema.parse("http://example.com:80")).toBe(
      "http://example.com",
    );
    for (const value of [
      "https://*.example.com",
      "https://example.com/path",
      "https://example.com/?token=secret",
      "https://example.com/?",
      "https://example.com/#",
      "https://user:pass@example.com",
      "file:///tmp/page.html",
    ])
      expect(browserOriginSchema.safeParse(value).success, value).toBe(false);
  });

  it("accepts only canonical recorded HTTP origins", () => {
    expect(recordedBrowserOriginSchema.parse("https://app.example.test")).toBe(
      "https://app.example.test",
    );
    for (const value of [
      "https://%2A.example.com",
      "https://*.example.com",
      "https://Example.COM:443",
    ])
      expect(recordedBrowserOriginSchema.safeParse(value).success, value).toBe(
        false,
      );
  });

  it("accepts only literal loopback HTTP CDP endpoints", () => {
    for (const value of ["http://127.0.0.1:9222", "http://[::1]:9222"])
      expect(browserObservationEndpointSchema.parse(value).url).toBe(value);
    for (const value of [
      "http://localhost:9222",
      "http://192.168.1.2:9222",
      "https://127.0.0.1:9222",
      "http://127.0.0.1:9222/json/list",
      "http://127.0.0.1:9222/?",
      "http://127.0.0.1:9222/#",
      "http://user:pass@127.0.0.1:9222",
    ])
      expect(
        browserObservationEndpointSchema.safeParse(value).success,
        value,
      ).toBe(false);
  });

  it("accepts a loopback browser socket and records it without its identifier", () => {
    expect(
      browserObservationEndpointSchema.parse("http://127.0.0.1:9222/"),
    ).toEqual({
      transport: "http_discovery",
      url: "http://127.0.0.1:9222",
      recorded: "http://127.0.0.1:9222",
    });
    expect(
      browserObservationEndpointSchema.parse(
        "ws://[::1]:9222/devtools/browser/0b1c-socket-id",
      ),
    ).toEqual({
      transport: "browser_websocket",
      url: "ws://[::1]:9222/devtools/browser/0b1c-socket-id",
      recorded: "ws://[::1]:9222/devtools/browser/[REDACTED]",
    });
    for (const value of [
      "ws://127.0.0.1/devtools/browser/id",
      "ws://localhost:9222/devtools/browser/id",
      "wss://127.0.0.1:9222/devtools/browser/id",
      "ws://user:pass@127.0.0.1:9222/devtools/browser/id",
      "ws://127.0.0.1:9222/devtools/browser/id?token=x",
      "ws://127.0.0.1:9222/devtools/browser/id#fragment",
      "ws://127.0.0.1:9222/devtools/browser/id?",
      "ws://127.0.0.1:9222/devtools/browser/id#",
      "ws://127.0.0.1:9222/devtools/browser/",
      "ws://127.0.0.1:9222/devtools/browser/id/extra",
      "ws://127.0.0.1:9222/devtools/page/id",
    ])
      expect(
        browserObservationEndpointSchema.safeParse(value).success,
        value,
      ).toBe(false);
  });

  it("accepts recorded browser sockets only in their redacted form", () => {
    for (const value of [
      "http://127.0.0.1:9222",
      "ws://127.0.0.1:9222/devtools/browser/[REDACTED]",
    ])
      expect(
        recordedBrowserObservationEndpointSchema.safeParse(value).success,
        value,
      ).toBe(true);
    expect(
      recordedBrowserObservationEndpointSchema.safeParse(
        "ws://127.0.0.1:9222/devtools/browser/0b1c-socket-id",
      ).success,
    ).toBe(false);
  });
});

it("normalizes equivalent loopback browser-socket spellings while keeping IPv4, IPv6, and socket IDs distinct", () => {
  expect(
    browserObservationEndpointSchema.parse(
      "WS://[0:0:0:0:0:0:0:1]:09222/devtools/browser/0b1c-socket-id",
    ),
  ).toEqual({
    transport: "browser_websocket",
    url: "ws://[::1]:9222/devtools/browser/0b1c-socket-id",
    recorded: "ws://[::1]:9222/devtools/browser/[REDACTED]",
  });
  expect(
    browserObservationEndpointSchema.parse(
      "WS://127.0.0.1:0080/devtools/browser/0b1c-socket-id",
    ),
  ).toEqual({
    transport: "browser_websocket",
    url: "ws://127.0.0.1:80/devtools/browser/0b1c-socket-id",
    recorded: "ws://127.0.0.1:80/devtools/browser/[REDACTED]",
  });
  expect(
    browserObservationEndpointSchema.parse(
      "WS://[0000:0000:0000:0000:0000:0000:0000:0001]:09222/devtools/browser/0b1c-socket-id",
    ).url,
  ).toBe(
    browserObservationEndpointSchema.parse(
      "ws://[::1]:9222/devtools/browser/0b1c-socket-id",
    ).url,
  );
  expect(
    browserObservationEndpointSchema.parse(
      "ws://127.0.0.1:9222/devtools/browser/0b1c-socket-id",
    ).url,
  ).not.toBe(
    browserObservationEndpointSchema.parse(
      "ws://[::1]:9222/devtools/browser/0b1c-socket-id",
    ).url,
  );
  expect(
    browserObservationEndpointSchema.parse(
      "ws://127.0.0.1:9222/devtools/browser/Socket-Id",
    ).url,
  ).not.toBe(
    browserObservationEndpointSchema.parse(
      "ws://127.0.0.1:9222/devtools/browser/socket-id",
    ).url,
  );
});

describe("browser observation sensitive surfaces and retention", () => {
  it("removes only URL userinfo and preserves the original query and fragment", () => {
    expect(
      sanitizeBrowserUrl(
        "https://user:pass@app.example.test/path?token=secret&mode=full&token=again#part",
      ),
    ).toEqual({
      url: "https://app.example.test/path?token=secret&mode=full&token=again#part",
      origin: "https://app.example.test",
      query_parameter_names: ["token", "mode", "token"],
      redacted: true,
    });

    const backslashAuthority = String.raw`https:\\user:pass@app.example.test/path?x=a+b&x=two#part`;
    const sanitized = sanitizeBrowserUrl(backslashAuthority);
    expect(sanitized.url).toBe(
      "https://app.example.test/path?x=a+b&x=two#part",
    );
    expect(sanitized.url).not.toContain("user:pass");
    expect(sanitized.redacted).toBe(true);
  });

  it("preserves path userinfo-like text after a special-scheme backslash", () => {
    const suffix = String.raw`\path@tail/../keep?x=1#frag`;
    expect(
      sanitizeBrowserUrl(`https://user:pass@app.example.test${suffix}`),
    ).toEqual({
      url: `https://app.example.test${suffix}`,
      origin: "https://app.example.test",
      query_parameter_names: ["x"],
      redacted: true,
    });
    expect(sanitizeBrowserUrl(`https://app.example.test${suffix}`)).toEqual({
      url: `https://app.example.test${suffix}`,
      origin: "https://app.example.test",
      query_parameter_names: ["x"],
      redacted: false,
    });
    expect(
      sanitizeBrowserUrl(
        String.raw`custom://user:pass@host\name@tail/path?x=1#frag`,
      ),
    ).toEqual({
      url: "custom://tail/path?x=1#frag",
      origin: null,
      query_parameter_names: ["x"],
      redacted: true,
    });
    expect(
      sanitizeBrowserUrl("https://us\ter:pass@app.example.test/path?x=1#frag"),
    ).toEqual({
      url: "https://app.example.test/path?x=1#frag",
      origin: "https://app.example.test",
      query_parameter_names: ["x"],
      redacted: true,
    });
  });

  it("retains ordinary query values and malformed URL diagnostics", () => {
    const longName = `a${"x".repeat(400)}`;
    const parameters = [
      `${longName}=secret`,
      ...Array.from(
        { length: 300 },
        (_value, index) => `k${String(index).padStart(3, "0")}=secret`,
      ),
    ].join("&");
    const sanitized = sanitizeBrowserUrl(
      `https://app.example.test/path?${parameters}`,
    );
    expect(sanitized.query_parameter_names).toHaveLength(301);
    expect(sanitized.query_parameter_names).toContain(longName);
    expect(sanitized.url).toContain(`${longName}=secret`);
    expect(sanitized.url).toContain("k299=secret");

    const oversized = sanitizeBrowserUrl(
      `https://app.example.test/${"p".repeat(70_000)}`,
    );
    expect(oversized.origin).toBe("https://app.example.test");
    expect(oversized.url.length).toBeGreaterThan(70_000);
    expect(oversized.redacted).toBe(false);

    const malformed = "https://[invalid?token=diagnostic#fragment";
    expect(sanitizeBrowserUrl(malformed)).toEqual({
      url: malformed,
      origin: null,
      query_parameter_names: [],
      redacted: false,
    });
    expect(sanitizeEndpointCandidate(malformed)).toBe(malformed);
    expect(sanitizeEndpointCandidate("/api/search?q=rea#results")).toBe(
      "/api/search?q=rea#results",
    );
  });
});

it.each([
  ["https://user:secret@api.example.test/v1", "https://api.example.test/v1"],
  ["https://user:secret@", "https://"],
  ["//user:secret@api.example.test/v1", "//api.example.test/v1"],
  ["https:user:secret@api.example.test/v1", "https://api.example.test/v1"],
  [
    "https://api.example.test/@scope/pkg",
    "https://api.example.test/@scope/pkg",
  ],
  ["https://api.example.test/?to=a@b", "https://api.example.test/?to=a@b"],
  ["user:secret@api.example.test", "user:secret@api.example.test"],
  ["/api/search?q=rea#results", "/api/search?q=rea#results"],
])(
  "removes URL userinfo from text that opens with an authority: %s",
  (text, expected) => {
    expect(removeTransportCredentials(text)).toBe(expected);
  },
);

describe("page inspection producer facts", () => {
  const inspection = () =>
    createWebPageInspection([
      {
        source: "fetch('/api');",
        scriptKey: `scr_${"a".repeat(64)}`,
        url: "https://app.example.test/main.js",
        origin: "https://app.example.test",
        cdpHash: "hash",
      },
    ]);
  const axNode = {
    node_id: "root",
    parent_id: null,
    role: "RootWebArea",
    name: null,
    description: null,
    ignored: false,
    states: [],
  };
  const worker = {
    target_id: "worker-1",
    type: "worker",
    url: "https://app.example.test/worker.js",
    origin: "https://app.example.test",
    attached: false,
    opener_target_id: null,
    parent_frame_id: null,
  };

  it.each([
    ["script frame_id", ["scripts", "items", 0, "frame_id"]],
    ["accessibility states", ["accessibility", "nodes", 0, "states"]],
    ["worker opener_target_id", ["workers", 0, "opener_target_id"]],
    ["worker parent_frame_id", ["workers", 0, "parent_frame_id"]],
  ] as const)("refuses an inspection without the %s", (_label, path) => {
    const base = inspection();
    const input = structuredClone({
      ...base,
      accessibility: { ...base.accessibility, nodes: [axNode] },
      workers: [worker],
    });
    expect(webPageInspectionSchema.safeParse(input).success).toBe(true);
    const parent = path
      .slice(0, -1)
      .reduce<unknown>(
        (value, key) => Reflect.get(value as object, key),
        input,
      );
    Reflect.deleteProperty(parent as object, path.at(-1)!);
    const parsed = webPageInspectionSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toContainEqual(
      path,
    );
  });
});

describe("browser URL target identity", () => {
  it("names the reported page URL without userinfo, keeping its query and fragment", () => {
    const identity = browserUrlTargetIdentity(
      "https://user:pass@app.example.test/path?token=secret#part",
    );
    expect(identity).toEqual({
      kind: "url",
      url: "https://app.example.test/path?token=secret#part",
      origin: "https://app.example.test",
    });
    expect(urlTargetIdentitySchema.parse(identity)).toEqual(identity);

    const backslash = browserUrlTargetIdentity(
      String.raw`https:\\user:pass@app.example.test/path`,
    );
    expect(urlTargetIdentitySchema.parse(backslash)).toMatchObject({
      origin: "https://app.example.test",
    });
    expect(JSON.stringify(backslash)).not.toContain("user:pass");
  });

  it("names an opaque origin as null", () => {
    expect(browserUrlTargetIdentity("about:blank")).toEqual({
      kind: "url",
      url: "about:blank",
      origin: null,
    });
  });

  it("does not identify a document whose URL was withheld or is not a URL", () => {
    for (const value of ["[unsupported-url]", ""])
      expect(browserUrlTargetIdentity(value)).toEqual(
        unknownTarget("not-observed"),
      );
  });
});
