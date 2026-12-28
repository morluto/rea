import { describe, expect, it } from "vitest";

import { safeResponseMetadata as projectResponseMetadata } from "./CdpSafeMetadata.js";
import { readCdpResponseReceived } from "./CdpNetworkEventFacts.js";
import type { UnknownRecord } from "./CdpCaptureValues.js";

const safeResponseMetadata = (
  requestId: string,
  url: string,
  response: UnknownRecord,
  allowedOrigins: ReadonlySet<string>,
) => {
  const facts = readCdpResponseReceived({ requestId, response }).response;
  if (facts === undefined)
    throw new Error("Expected a response fixture record");
  return projectResponseMetadata(requestId, url, facts, allowedOrigins);
};

const origin = "https://app.example.test";

describe("structured COOP and COEP declarations", () => {
  it.each([
    ["same-origin", "same-origin"],
    ['same-origin; report-to="coop"', "same-origin"],
    ['require-corp; report-to="coep"', "require-corp"],
    ['credentialless; report-to="a; b, c"', "credentialless"],
    [String.raw`same-origin; report-to="a\"b\\c"`, "same-origin"],
    [
      "same-origin; enabled; n=-999999999999999; f=999999999999.999",
      "same-origin",
    ],
    ["same-origin; flag=?0; bin=:YQ:; date=@123", "same-origin"],
    ['same-origin; label=%"%c3%a9"', "same-origin"],
    ["same-origin; value=one; value=two", "same-origin"],
    ['  same-origin;  report-to="coop"  ', "same-origin"],
    ["FuturePolicy", "FuturePolicy"],
    ['same-origin; report-to="unterminated', null],
    [String.raw`same-origin; report-to="bad\q"`, null],
    ["same-origin; Report-To=endpoint", null],
    ["same-origin ; report-to=endpoint", null],
    ["same-origin; report-to =endpoint", null],
    ["same-origin; report-to= endpoint", null],
    ["same-origin; report-to=", null],
    ["same-origin;", null],
    ["same-origin, require-corp", null],
    ["same-origin\nrequire-corp", null],
    ['"same-origin"; report-to="coop"', null],
    ["same-origin; n=1000000000000000", null],
    ["same-origin; f=1.1234", null],
    ["same-origin; b=?2", null],
    ["same-origin; bin=:a:", null],
    ["same-origin; bin=:YQ=:", null],
    ['same-origin; label=%"%ff"', null],
    ['same-origin; label=%"%C3%A9"', null],
    ['same-origin; label="é"', null],
    ["same-origin\t", null],
    ["", null],
    [undefined, null],
  ] as const)(
    "parses the complete structured token item %j",
    (value, expected) => {
      const captured = safeResponseMetadata(
        "policies",
        `${origin}/page`,
        {
          headers: { "Cross-Origin-Opener-Policy": value },
        },
        new Set([origin]),
      );
      expect(captured.response.policies.coop).toBe(expected);
    },
  );

  it("distinguishes malformed field policies from an independent valid declaration", () => {
    const { response } = safeResponseMetadata(
      "policies",
      `${origin}/page`,
      {
        headers: {
          "Cross-Origin-Opener-Policy": 'same-origin; report-to="coop"',
          "Cross-Origin-Embedder-Policy": "require-corp; report-to=",
          "Cross-Origin-Resource-Policy":
            'same-origin; report-to="not-structured"',
          "X-Content-Type-Options": 'nosniff; report-to="not-structured"',
        },
      },
      new Set([origin]),
    );
    expect(response.policies).toMatchObject({
      coop: "same-origin",
      coep: null,
      corp: null,
      x_content_type_options: null,
    });
  });
});

describe("media type parameter preservation", () => {
  it.each([
    [
      'Multipart/Mixed; boundary="AaB03x"',
      'multipart/mixed; boundary="AaB03x"',
    ],
    [
      'Application/LD+JSON; profile="https://api.example/Profiles/Book;V=One,Two"',
      'application/ld+json; profile="https://api.example/Profiles/Book;V=One,Two"',
    ],
    [
      'Application/X-Protobuf; type="Example.Message"',
      'application/x-protobuf; type="Example.Message"',
    ],
  ])(
    "preserves case-sensitive media type parameters in %s",
    (raw, expected) => {
      const linkType = raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      const captured = safeResponseMetadata(
        "request-media-type",
        `${origin}/page`,
        {
          mimeType: `  ${raw}  `,
          headers: {
            "Content-Encoding": " GZip ",
            Link: `</resource>; rel="PreLoad MCP"; type="${linkType}"; as=SCRIPT; crossorigin=ANONYMOUS`,
          },
        },
        new Set([origin]),
      );

      expect(captured.response.mime_type).toBe(expected);
      expect(captured.response.content_encoding).toBe("gzip");
      expect(captured.response.links).toMatchObject([
        {
          href: `${origin}/resource`,
          destination_scope: "approved",
          context_url: `${origin}/page`,
          context_scope: "approved",
          rel: ["preload", "mcp"],
          type: expected,
          as: "script",
          crossorigin: "anonymous",
        },
      ]);
      expect(captured.agentHints).toEqual([
        {
          mechanism: "link_rel",
          declaration: "preload mcp",
          url: `${origin}/resource`,
          trust: "page-declared-untrusted",
        },
      ]);
    },
  );
});

describe("safe CDP response metadata", () => {
  it("drops credential headers and preserves complete local link URLs", () => {
    const captured = safeResponseMetadata(
      "request-1",
      `${origin}/api`,
      {
        mimeType: "application/json",
        headers: {
          Authorization: "Bearer credential-secret",
          Cookie: "session=cookie-secret",
          "Set-Cookie": "session=response-secret",
          Link: `</agent?token=link-secret>; rel="mcp service-desc"; title="a,b", <https://private.example.test/x>; rel="mcp"`,
          "Content-Security-Policy":
            "default-src 'self'; script-src 'nonce-nonce-secret' 'sha256-hash-secret' https://private.example.test",
          "Permissions-Policy":
            "camera=(), geolocation=(self), invalid secret=()",
          "X-Model-Context": "agent-header-secret",
        },
      },
      new Set([origin]),
    );

    expect(captured.response).toMatchObject({
      url: `${origin}/api`,
      csp: {
        nonce_count: 1,
        hash_count: 1,
        directives: expect.arrayContaining([
          expect.objectContaining({
            name: "script-src",
            sources: expect.arrayContaining([
              { kind: "external_origin", value: null },
            ]),
          }),
        ]),
      },
      links: [
        {
          href: `${origin}/agent?token=link-secret`,
          destination_scope: "approved",
          rel: ["mcp", "service-desc"],
          as: null,
          type: null,
          crossorigin: null,
        },
        expect.objectContaining({
          href: "https://private.example.test/x",
          destination_scope: "outside_policy",
        }),
      ],
      policies: { permissions_policy_features: ["camera", "geolocation"] },
    });
    expect(captured.agentHints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mechanism: "link_rel" }),
        expect.objectContaining({
          mechanism: "response_header",
          declaration: "x-model-context",
        }),
      ]),
    );
    const serialized = JSON.stringify(captured);
    for (const secret of [
      "credential-secret",
      "cookie-secret",
      "response-secret",
      "nonce-secret",
      "hash-secret",
      "agent-header-secret",
    ])
      expect(serialized).not.toContain(secret);
  });

  it("reports well-known agent resources as untrusted observations", () => {
    const captured = safeResponseMetadata(
      "request-2",
      `${origin}/.well-known/mcp?token=secret`,
      { headers: {} },
      new Set([origin]),
    );

    expect(captured.agentHints).toEqual([
      {
        mechanism: "well_known_resource",
        declaration: "/.well-known/mcp",
        url: `${origin}/.well-known/mcp?token=secret`,
        trust: "page-declared-untrusted",
      },
    ]);
  });

  it.each(["/.well-known/MCP", "/.WELL-KNOWN/mcp"])(
    "does not case-fold a different well-known resource path: %s",
    (path) => {
      const captured = safeResponseMetadata(
        "request-case-variant",
        `${origin}${path}`,
        { headers: {} },
        new Set([origin]),
      );
      expect(captured.response.url).toBe(`${origin}${path}`);
      expect(captured.agentHints).toEqual([]);
    },
  );
});

it("retains all projected metadata and hints in a large header inventory", () => {
  const csp = Array.from(
    { length: 105 },
    (_, index) => `x-${String(index)} 'self'`,
  ).join("; ");
  const paths = Array.from({ length: 105 }, (_, index) => `/${String(index)}`);
  const links = paths
    .map((path) => `<${path}>; rel="mcp service-desc"`)
    .join(", ");
  const permissions = Array.from(
    { length: 205 },
    (_, index) => `feature-${String(index)}=()`,
  ).join(", ");
  const headers = Object.fromEntries(
    Array.from({ length: 501 }, (_, index) => [
      `x-extra-${String(index)}`,
      "ok",
    ]),
  );
  const captured = safeResponseMetadata(
    "request-1",
    `${origin}/api`,
    {
      mimeType: "application/json",
      headers: {
        ...headers,
        "Content-Security-Policy": csp,
        Link: links,
        "Permissions-Policy": permissions,
        "X-Model-Context": "present-after-many-headers",
      },
    },
    new Set([origin]),
  );

  expect(captured.response.csp.directives).toHaveLength(105);
  expect(captured.response.links).toHaveLength(105);
  expect(captured.response.policies.permissions_policy_features).toHaveLength(
    205,
  );
  expect(captured.agentHints).toEqual([
    ...paths.map((path) => ({
      mechanism: "link_rel",
      declaration: "mcp service-desc",
      url: origin + path,
      trust: "page-declared-untrusted",
    })),
    {
      mechanism: "response_header",
      declaration: "x-model-context",
      url: null,
      trust: "page-declared-untrusted",
    },
  ]);
});

describe("safe CDP response metadata CSP sources", () => {
  it("resolves scheme-less CSP hosts in the protected scheme and keeps wildcard scopes external", () => {
    const { response } = safeResponseMetadata(
      "request-csp",
      `${origin}/api`,
      {
        headers: {
          "Content-Security-Policy":
            "script-src cdn.example.test app.example.test private.example.test https://api.other.test *.trusted.test * 'self'",
        },
      },
      new Set([
        origin,
        "https://cdn.example.test",
        "http://private.example.test",
      ]),
    );

    expect(response.csp.directives).toEqual([
      {
        name: "script-src",
        sources: [
          { kind: "approved_origin", value: "https://cdn.example.test" },
          { kind: "approved_origin", value: origin },
          { kind: "external_origin", value: null },
          { kind: "external_origin", value: null },
          { kind: "external_origin", value: null },
          { kind: "external_origin", value: null },
          { kind: "keyword", value: "'self'" },
        ],
      },
    ]);
  });

  it("preserves CSP policies across field boundaries and ignores repeats within each policy", () => {
    const { response } = safeResponseMetadata(
      "request-csp-repeated",
      `${origin}/api`,
      {
        headers: {
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; Script-Src 'unsafe-inline' 'nonce-abc', " +
            "script-src https://private.example.test; img-src data:\n" +
            "script-src data:\r\nscript-src 'none'",
        },
      },
      new Set([origin]),
    );

    expect(response.csp).toEqual({
      directives: [
        {
          name: "default-src",
          sources: [{ kind: "keyword", value: "'self'" }],
        },
        { name: "script-src", sources: [{ kind: "keyword", value: "'self'" }] },
        {
          name: "script-src",
          sources: [{ kind: "external_origin", value: null }],
        },
        { name: "img-src", sources: [{ kind: "scheme", value: "data:" }] },
        { name: "script-src", sources: [{ kind: "scheme", value: "data:" }] },
        { name: "script-src", sources: [{ kind: "keyword", value: "'none'" }] },
      ],
      nonce_count: 0,
      hash_count: 0,
    });
  });

  it("counts only complete CSP3 nonce and hash sources", () => {
    const captured = safeResponseMetadata(
      "request-csp-nonce",
      `${origin}/api`,
      {
        headers: {
          "Content-Security-Policy":
            "script-src 'nonce-YQ==' 'nonce-@@@' 'nonce-truncated 'sha256-' 'sha384-abc=' 'sha512-abcd===' 'self'",
        },
      },
      new Set([origin]),
    );

    expect(captured.response.csp).toEqual({
      directives: [
        {
          name: "script-src",
          sources: [{ kind: "keyword", value: "'self'" }],
        },
      ],
      nonce_count: 1,
      hash_count: 1,
    });
    const serialized = JSON.stringify(captured);
    for (const secret of ["YQ", "@@@", "truncated", "sha384-abc", "abcd"])
      expect(serialized).not.toContain(secret);
  });
});

describe("non-source CSP directive tokens", () => {
  it("classifies unquoted non-source CSP directive tokens as other while keeping keywords", () => {
    const { response } = safeResponseMetadata(
      "request-csp-non-source",
      `${origin}/api`,
      {
        headers: {
          "Content-Security-Policy":
            "sandbox allow-scripts allow-forms; " +
            "report-to csp-endpoint; " +
            "trusted-types default dompurify * 'allow-duplicates' 'none'; " +
            "require-trusted-types-for 'script' script; " +
            "script-src 'self' app.example.test private.example.test https:",
        },
      },
      new Set([origin]),
    );

    expect(response.csp).toEqual({
      directives: [
        {
          name: "sandbox",
          sources: [
            { kind: "other", value: null },
            { kind: "other", value: null },
          ],
        },
        {
          name: "report-to",
          sources: [{ kind: "other", value: null }],
        },
        {
          name: "trusted-types",
          sources: [
            { kind: "other", value: null },
            { kind: "other", value: null },
            { kind: "other", value: null },
            { kind: "keyword", value: "'allow-duplicates'" },
            { kind: "keyword", value: "'none'" },
          ],
        },
        {
          name: "require-trusted-types-for",
          sources: [
            { kind: "keyword", value: "'script'" },
            { kind: "other", value: null },
          ],
        },
        {
          name: "script-src",
          sources: [
            { kind: "keyword", value: "'self'" },
            { kind: "approved_origin", value: origin },
            { kind: "external_origin", value: null },
            { kind: "scheme", value: "https:" },
          ],
        },
      ],
      nonce_count: 0,
      hash_count: 0,
    });
  });

  it("does not classify allowed hostnames, schemes, or nonces in non-source CSP directives as origins or counts", () => {
    const captured = safeResponseMetadata(
      "request-csp-non-source-boundaries",
      `${origin}/api`,
      {
        headers: {
          "Content-Security-Policy":
            "SANDBOX; " +
            "Report-To app.example.test https:; " +
            "Trusted-Types 'ALLOW-DUPLICATES' 'nonce-secret' 'sha256-YQ=='",
        },
      },
      new Set([origin]),
    );

    expect(captured.response.csp).toEqual({
      directives: [
        { name: "sandbox", sources: [] },
        {
          name: "report-to",
          sources: [
            { kind: "other", value: null },
            { kind: "other", value: null },
          ],
        },
        {
          name: "trusted-types",
          sources: [
            { kind: "keyword", value: "'allow-duplicates'" },
            { kind: "other", value: null },
            { kind: "other", value: null },
          ],
        },
      ],
      nonce_count: 0,
      hash_count: 0,
    });
    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("YQ==");
  });
});

const captureOwnedLinks = (link: string) =>
  safeResponseMetadata(
    "owned",
    "https://owned.test/page",
    {
      headers: { Link: link },
    },
    new Set(["https://owned.test"]),
  ).response.links;

it("retains declarations and untrusted hints across comma, LF, and CRLF field boundaries", () => {
  const separators = [
    ["comma", ", "],
    ["lf", "\n"],
    ["crlf", "\r\n"],
  ] as const;
  const link = separators
    .map(
      ([id, separator]) =>
        `</assets/${id},blue.js>; rel="preload"; type="text/javascript; charset=utf-8"; title="a,b"${separator}</${id}/agent?selected=keep>; rel="mcp service-desc"`,
    )
    .join("\n");
  const { response, agentHints } = safeResponseMetadata(
    "document-response",
    `${origin}/page`,
    { headers: { Link: link } },
    new Set([origin]),
  );

  expect(response.links).toMatchObject(
    separators.flatMap(([id]) => [
      {
        href: `${origin}/assets/${id},blue.js`,
        rel: ["preload"],
        type: "text/javascript; charset=utf-8",
      },
      {
        href: `${origin}/${id}/agent?selected=keep`,
        rel: ["mcp", "service-desc"],
      },
    ]),
  );
  expect(agentHints).toEqual(
    separators.map(([id]) => ({
      mechanism: "link_rel",
      declaration: "mcp service-desc",
      url: `${origin}/${id}/agent?selected=keep`,
      trust: "page-declared-untrusted",
    })),
  );
});

it("keeps non-HTTP whitespace inside relation tokens", () => {
  const relations = ["\u00a0", "\u000b", "\u000c", "\u2003", "\ufeff"].flatMap(
    (separator) => [
      [`"alternate${separator}mcp"`, `alternate${separator}mcp`],
      [`${separator}mcp${separator}`, `${separator}mcp${separator}`],
      [`"${separator}mcp${separator}"`, `${separator}mcp${separator}`],
    ],
  );
  const { response, agentHints } = safeResponseMetadata(
    "owned",
    "https://owned.test/page",
    {
      headers: {
        Link: relations
          .map(
            ([declaration], index) =>
              `</agent/${String(index)}>; rel=${declaration}`,
          )
          .join("\n"),
      },
    },
    new Set(["https://owned.test"]),
  );
  expect(response.links).toMatchObject(
    relations.map(([, token], index) => ({
      href: `https://owned.test/agent/${String(index)}`,
      rel: [token],
    })),
  );
  expect(agentHints).toEqual([]);
});

it("does not trim non-HTTP whitespace into link or parameter syntax", () => {
  expect(captureOwnedLinks("\u00a0</agent>; rel=mcp")).toEqual([]);
  const links = captureOwnedLinks(
    "</agent>; \u00a0rel=mcp; rel\u00a0=service-desc",
  );
  expect(links[0]?.rel).toEqual([]);
});

it("uses HTTP spaces and tabs for relation and parameter boundaries", () => {
  const captured = safeResponseMetadata(
    "owned",
    "https://owned.test/page",
    { headers: { Link: '\t</agent>; \trel\t=\t" MCP\t service-desc "\t' } },
    new Set(["https://owned.test"]),
  );
  expect(captured.response.links[0]?.rel).toEqual(["mcp", "service-desc"]);
  expect(captured.agentHints).toContainEqual({
    mechanism: "link_rel",
    declaration: "mcp service-desc",
    url: "https://owned.test/agent",
    trust: "page-declared-untrusted",
  });
});

it("keeps delimiters scoped to each CDP field line", () => {
  const links = captureOwnedLinks(
    '</first>; title="unterminated\n</agent>; rel=mcp',
  );
  expect(links.map(({ href }) => href)).toEqual([
    "https://owned.test/first",
    "https://owned.test/agent",
  ]);
  expect(links[1]?.rel).toEqual(["mcp"]);
});

it("preserves URI and quoted delimiters without merging neighboring links", () => {
  const links = captureOwnedLinks(
    [
      '</assets/red,blue.js>; rel="preload"; as=script',
      '</plugin.js>; rel="preload"; type="text/javascript; charset=utf-8"; title="a,b"',
      String.raw`</paired-slash.js>; title="ends with \\"; rel="preload"`,
      String.raw`</escaped-quote.js>; title="quoted \" comma, value"; rel="preload"`,
      String.raw`</title.js>; title="a \"; rel=ignored, <"; rel=preload; as=script`,
      '<https://elsewhere.test/red,blue.js>; rel="preload"',
      '</ordinary.js>; rel="modulepreload"',
    ].join(", "),
  );
  expect(links).toMatchObject([
    {
      href: "https://owned.test/assets/red,blue.js",
      as: "script",
      rel: ["preload"],
    },
    {
      href: "https://owned.test/plugin.js",
      type: "text/javascript; charset=utf-8",
    },
    { href: "https://owned.test/paired-slash.js", rel: ["preload"] },
    { href: "https://owned.test/escaped-quote.js", rel: ["preload"] },
    { href: "https://owned.test/title.js", rel: ["preload"], as: "script" },
    {
      href: "https://elsewhere.test/red,blue.js",
      destination_scope: "outside_policy",
    },
    {
      href: "https://owned.test/ordinary.js",
      rel: ["modulepreload"],
      destination_scope: "approved",
    },
  ]);
});

describe("safe CDP response metadata referrer policy", () => {
  it.each<[string | undefined, string | null]>([
    [
      "no-referrer, strict-origin-when-cross-origin",
      "strict-origin-when-cross-origin",
    ],
    ["origin, future-policy", "origin"],
    ["future-policy, no-referrer", "no-referrer"],
    ["unsafe-url, NO-REFERRER", "unsafe-url"],
    ["origin,, no-referrer", "no-referrer"],
    ["no-referrer\nstrict-origin", "strict-origin"],
    ["no-referrer\r\nfuture-policy", "no-referrer"],
    ["future-policy", null],
    ['unsafe-url, "no-referrer"', null],
    ["no-referrer; report-to=x, origin", null],
    ["origin, no-referrer; report-to=x", null],
    ["origin, \u00a0no-referrer", null],
    ["\u00a0no-referrer, origin", null],
    ["NO-REFERRER", null],
    ["NO-REFERRER, origin", "origin"],
    ["origin, \u212a", null],
    ["origin, \u017f", null],
    ["never, always, default, origin-when-crossorigin", null],
    ["no-referrer, never, always", "no-referrer"],
    ['"no-referrer"', null],
    ["no-referrer; report-to=x", null],
    ["", null],
    [undefined, null],
    ...[
      "no-referrer",
      "no-referrer-when-downgrade",
      "same-origin",
      "origin",
      "strict-origin",
      "origin-when-cross-origin",
      "strict-origin-when-cross-origin",
      "unsafe-url",
    ].map((policy): [string, string] => [policy, policy]),
  ])("normalizes declared Referrer-Policy %s", (raw, expected) => {
    const captured = safeResponseMetadata(
      "request-referrer",
      `${origin}/api`,
      {
        headers: { "Referrer-Policy": raw },
      },
      new Set([origin]),
    );
    expect(captured.response.policies.referrer_policy).toBe(expected);
  });

  it.each<[string | number | undefined, number | null]>([
    ["100", 100],
    [" 0 ", 0],
    [100, 100],
    ["-5", null],
    ["+12", null],
    ["0x10", null],
    ["1e3", null],
    ["9007199254740991", 9007199254740991],
    ["9007199254740992", null],
    [undefined, null],
  ])("declares Content-Length %j only for decimal digits", (raw, expected) => {
    const captured = safeResponseMetadata(
      "request-length",
      `${origin}/api`,
      { headers: raw === undefined ? {} : { "Content-Length": raw } },
      new Set([origin]),
    );
    expect(captured.response.content_length).toBe(expected);
  });

  it.each<[string, number | null]>([
    ["100\n100", 100],
    ["100, 100", 100],
    ["100,100\n 100 ", 100],
    ["100\n200", null],
    ["100, 200", null],
    ["100\n", null],
    ["100,", null],
    ["100\n+100", null],
    ["9007199254740992\n9007199254740992", null],
  ])(
    "declares repeated Content-Length %j only when every value matches",
    (raw, expected) => {
      const captured = safeResponseMetadata(
        "request-length-repeated",
        `${origin}/api`,
        { headers: { "Content-Length": raw } },
        new Set([origin]),
      );
      expect(captured.response.content_length).toBe(expected);
    },
  );
});

describe("Link context identity and display", () => {
  it.each([
    [
      "https://user:secret@app.example.test/page",
      "/page",
      true,
      `${origin}/page`,
      "approved",
    ],
    [
      "https://user:secret@app.example.test/page",
      "https://user:secret@app.example.test/page",
      true,
      `${origin}/page`,
      "approved",
    ],
    [
      `${origin}/page`,
      "https://other:secret@app.example.test/page",
      false,
      `${origin}/page`,
      "approved",
    ],
    [`${origin}/page`, "http://[", false, "http://[", "unsupported"],
    ["http://[", "/page", false, "/page", "unsupported"],
    [
      `${origin}/page`,
      "https://elsewhere.test/page",
      false,
      "https://elsewhere.test/page",
      "outside_policy",
    ],
  ] as const)(
    "preserves resolved context identity for response %s and anchor %s",
    (responseUrl, anchor, matches, displayUrl, scope) => {
      const captured = safeResponseMetadata(
        "context",
        `${origin}/page`,
        {
          url: responseUrl,
          headers: { Link: `</agent>; rel=mcp; anchor="${anchor}"` },
        },
        new Set([origin]),
      );
      expect(captured.response.links[0]).toMatchObject({
        context_url: displayUrl,
        context_scope: scope,
      });
      expect(
        captured.agentHints.filter(({ mechanism }) => mechanism === "link_rel"),
      ).toHaveLength(matches ? 1 : 0);
      expect(JSON.stringify(captured)).not.toContain("secret");
    },
  );
});

describe("response metadata whitespace boundaries", () => {
  it.each(["\u00a0", "\u2003", "\ufeff", "\v"])(
    "keeps %j out of CSP delimiters and HTTP optional whitespace",
    (whitespace) => {
      const captured = safeResponseMetadata(
        "whitespace",
        `${origin}/page`,
        {
          mimeType: `${whitespace}Text/Plain${whitespace}`,
          headers: {
            "Content-Security-Policy":
              `default-src${whitespace}'self'; ` +
              `script-src 'self'${whitespace}https:; ` +
              `${whitespace}img-src data:`,
            "Content-Length": `${whitespace}100${whitespace}`,
            "Cross-Origin-Resource-Policy": `${whitespace}same-origin${whitespace}`,
            "X-Content-Type-Options": `${whitespace}nosniff${whitespace}`,
            "Referrer-Policy": `${whitespace}no-referrer${whitespace}`,
            "Permissions-Policy": `${whitespace}camera=(), geolocation=()`,
            "Content-Encoding": `${whitespace}GZip${whitespace}`,
          },
        },
        new Set([origin]),
      );
      expect(captured.response.csp).toEqual({
        directives:
          whitespace === "\v"
            ? [
                {
                  name: "script-src",
                  sources: [{ kind: "other", value: null }],
                },
              ]
            : [],
        nonce_count: 0,
        hash_count: 0,
      });
      expect(captured.response.content_length).toBeNull();
      expect(captured.response.policies).toMatchObject({
        corp: null,
        x_content_type_options: null,
        referrer_policy: null,
        permissions_policy_features: ["geolocation"],
      });
      expect(captured.response.mime_type).toBe(
        `${whitespace}text/plain${whitespace}`,
      );
      expect(captured.response.content_encoding).toBe(
        `${whitespace}gzip${whitespace}`,
      );
    },
  );

  it("accepts CSP ASCII whitespace and HTTP SP/HTAB at their owning boundaries", () => {
    const captured = safeResponseMetadata(
      "ascii-whitespace",
      `${origin}/page`,
      {
        headers: {
          "Content-Security-Policy":
            "\tdefault-src\f'self'\r; script-src\t'data' ",
          "Content-Length": "\t100 \t",
          "Cross-Origin-Resource-Policy": "\tsame-origin \t",
          "Referrer-Policy": "\tno-referrer \t",
        },
      },
      new Set([origin]),
    );
    expect(captured.response.csp.directives).toEqual([
      { name: "default-src", sources: [{ kind: "keyword", value: "'self'" }] },
      { name: "script-src", sources: [{ kind: "keyword", value: "'data'" }] },
    ]);
    expect(captured.response.content_length).toBe(100);
    expect(captured.response.policies.corp).toBe("same-origin");
    expect(captured.response.policies.referrer_policy).toBe("no-referrer");
  });
});

describe("cross-origin policy value grammars", () => {
  const policies = (headers: UnknownRecord) =>
    safeResponseMetadata(
      "request-policy-grammar",
      `${origin}/api`,
      { headers },
      new Set([origin]),
    ).response.policies;

  it.each([
    ["same-origin", "same-origin"],
    ["same-site", "same-site"],
    ["cross-origin", "cross-origin"],
    ["SAME-ORIGIN", null],
    ["Same-Site", null],
    ["same-origin-ish", null],
    ["same_origin", null],
    ["unsafe-none", null],
    ["same-site, same-origin", null],
  ] as const)(
    "reports only a grammatical CORP value for %j",
    (raw, expected) => {
      expect(policies({ "Cross-Origin-Resource-Policy": raw }).corp).toBe(
        expected,
      );
    },
  );

  it.each([
    ["nosniff", "nosniff"],
    ["NOSNIFF", "nosniff"],
    [" nosniff ", "nosniff"],
    ["nosniff\nnosniff", "nosniff"],
    ["nosniff, sniff", "nosniff"],
    ["sniff, nosniff", null],
    ["nosniff-ish", null],
    ["sniff", null],
  ] as const)(
    "reports only a grammatical X-Content-Type-Options value for %j",
    (raw, expected) => {
      expect(
        policies({ "X-Content-Type-Options": raw }).x_content_type_options,
      ).toBe(expected);
    },
  );
});
