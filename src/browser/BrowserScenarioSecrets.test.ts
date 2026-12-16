import { describe, expect, it } from "vitest";
import { browserScenarioSchema } from "../domain/browserScenario.js";
import { BrowserScenarioSecrets } from "./BrowserScenarioSecrets.js";
import { readResponseValues } from "./BrowserScenarioResponseValues.js";

const scenario = browserScenarioSchema.parse({
  browser: { mode: "launch", executable_path: "/fixture/chrome" },
  start_url: { url: "https://example.test/" },
  actions: [
    {
      step_id: "save",
      action: "request",
      method: "GET",
      path: "/value",
      save: [{ name: "token", json_pointer: "/token", secret: true }],
    },
  ],
});

it.each([
  'private-\ud800-"\\token',
  'private-\udc00-"\\token',
  'private-\ud83d\ude80-"\\token',
])(
  "retains exact saved values and redacts their JSON, UTF-8 and URL representations: %j",
  (token) => {
    const resolved = BrowserScenarioSecrets.resolve(scenario, {});
    if (!resolved.ok) throw resolved.error;
    const secrets = resolved.value;
    const action = scenario.actions[0]!;
    if (action.action !== "request") throw new Error("Expected request");
    const body = JSON.stringify({ token, other: "visible" });
    const selected = readResponseValues(Buffer.from(body), action.save, "fail");
    if (!selected.ok) throw new Error(selected.error.message);
    expect(selected.value.values[0]!.value).toBe(token);
    for (const { entry, value } of selected.value.values)
      secrets.save("save", entry.name, value, entry.secret);
    expect(secrets.savedValue("token")).toBe(token);
    const scalar = new TextDecoder().decode(new TextEncoder().encode(token));
    const marker = /^\[REDACTED:[^\]]+\]$/u;
    for (const value of [token, scalar]) {
      expect(secrets.redact(value)).toMatch(marker);
      const escaped = JSON.stringify(value);
      const redactedJson = secrets.redact(escaped);
      expect(redactedJson).not.toContain(escaped.slice(1, -1));
      expect(JSON.parse(redactedJson)).toMatch(marker);
      expect(secrets.fingerprint(value)).toEqual({
        value_state: "redacted-secret",
        value_sha256: null,
      });
    }
    const rawBytes = Buffer.from(token);
    expect(secrets.redactBytes(rawBytes).includes(rawBytes)).toBe(false);
    const destination = new URL("https://example.test/");
    destination.searchParams.set("value", token);
    expect(secrets.sanitizeUrl(destination.href)).toMatchObject({
      redacted: true,
    });
    const sanitized = secrets.sanitizeUrl(destination.href).url;
    expect(new URL(sanitized).searchParams.get("value")).toMatch(marker);
    const request = {};
    secrets.responseProtector("save", action.save)!(request);
    const protectedBody = secrets.admitResponseSecrets(
      request,
      Buffer.from(body),
      { maxBytes: 4096, maxAllocationBytes: 65536 },
    );
    expect(JSON.parse(protectedBody.toString())).toMatchObject({
      other: "visible",
    });
    expect(JSON.parse(protectedBody.toString()).token).toMatch(marker);
    expect(secrets.redact("unrelated value")).toBe("unrelated value");
  },
);

describe("browser scenario cursor redaction", () => {
  const resolveDeclared = (secret: string): BrowserScenarioSecrets => {
    const resolved = BrowserScenarioSecrets.resolve(
      browserScenarioSchema.parse({
        ...scenario,
        secrets: [
          { secret_id: "session", environment_variable: "REA_TEST_SESSION" },
        ],
      }),
      { REA_TEST_SESSION: secret },
    );
    if (!resolved.ok) throw resolved.error;
    return resolved.value;
  };

  it("keeps the browser-normalized query spelling out of unrelated text and bytes", () => {
    const secrets = resolveDeclared("a\n");
    const text = "banana alpha t=a https://app.example.test/a?q=a";
    expect(secrets.redact(text)).toBe(text);
    expect(secrets.redact(text, "response")).toBe(text);
    const bytes = Buffer.from(text);
    expect(secrets.redactBytes(bytes).equals(bytes)).toBe(true);
    expect(secrets.redactBytes(bytes, "response").equals(bytes)).toBe(true);
    expect(secrets.redact("x=a%0A")).not.toContain("a%0A");
    expect(
      secrets.redactBytes(Buffer.from("x=a%0A")).includes(Buffer.from("a%0A")),
    ).toBe(false);
  });

  it("applies the browser-normalized query spelling only to whole recorded query values", () => {
    const secrets = resolveDeclared("a\n");
    const recorded = new URL("https://app.example.test/a?t=a\n&q=banana#a")
      .href;
    expect(recorded).toBe("https://app.example.test/a?t=a&q=banana#a");
    const sanitized = secrets.sanitizeUrl(recorded);
    expect(sanitized.redacted).toBe(true);
    expect(new URL(sanitized.url).pathname).toBe("/a");
    expect(new URL(sanitized.url).searchParams.get("t")).not.toBe("a");
    expect(new URL(sanitized.url).searchParams.get("q")).toBe("banana");
    expect(new URL(sanitized.url).hash).toBe("#a");
    const unrelated = "https://app.example.test/a?q=banana&a=alpha";
    expect(secrets.sanitizeUrl(unrelated)).toMatchObject({
      url: unrelated,
      redacted: false,
    });
  });

  it("preserves recorded URL spelling and leaves malformed URL text alone", () => {
    const secrets = resolveDeclared("a\nb");
    const url =
      "https://app.example.test/a/../%62?t=ab&&keep=one+%2f&t=ab&flag#raw";
    expect(secrets.sanitizeUrl(url, "response")).toEqual({
      url: "https://app.example.test/a/../%62?t=[REDACTED:session]&&keep=one+%2f&t=[REDACTED:session]&flag#raw",
      origin: "https://app.example.test",
      query_parameter_names: ["t", "keep", "t", "flag"],
      redacted: true,
    });
    const malformed = "captured label?t=ab";
    expect(secrets.sanitizeUrl(malformed)).toMatchObject({
      url: malformed,
      redacted: false,
    });
  });

  it("counts the browser-normalized query spelling against the saved-value limit", () => {
    const fits = BrowserScenarioSecrets.resolve(scenario, {});
    if (!fits.ok) throw fits.error;
    fits.value.save("save", "token", `${"x".repeat(600_000)}\n`, true);
    const exceeds = BrowserScenarioSecrets.resolve(scenario, {});
    if (!exceeds.ok) throw exceeds.error;
    expect(() =>
      exceeds.value.save("save", "token", `${"x".repeat(700_000)}\n`, true),
    ).toThrow(/cannot be saved/u);
  });

  it("still redacts an ordinary declared token in text and bytes", () => {
    const secrets = resolveDeclared("tok-123");
    expect(secrets.redact("Bearer tok-123 ok")).not.toContain("tok-123");
    expect(
      secrets
        .redactBytes(Buffer.from("Bearer tok-123 ok"))
        .includes(Buffer.from("tok-123")),
    ).toBe(false);
  });

  it.each(["pass word/1", "pass word/1\n"])(
    "redacts a declared secret in the query spelling a browser reports: %j",
    (secret) => {
      const resolved = BrowserScenarioSecrets.resolve(
        browserScenarioSchema.parse({
          ...scenario,
          secrets: [
            { secret_id: "session", environment_variable: "REA_TEST_SESSION" },
          ],
        }),
        { REA_TEST_SESSION: secret },
      );
      if (!resolved.ok) throw resolved.error;
      const secrets = resolved.value;
      const reported = new URL(`https://app.example.test/api?t=${secret}`).href;
      expect(reported).toBe("https://app.example.test/api?t=pass%20word/1");
      expect(secrets.sanitizeUrl(reported).url).not.toContain("pass%20word/1");
    },
  );

  it("redacts the browser query spelling of a declared secret in text", () => {
    const secrets = resolveDeclared("pass word/1");
    expect(
      secrets.redact("GET https://app.example.test/api?t=pass%20word/1"),
    ).not.toContain("pass%20word/1");
  });

  it("redacts a declared secret with a newline that page code encoded itself", () => {
    const secret = "pass\n word/1";
    const resolved = BrowserScenarioSecrets.resolve(
      browserScenarioSchema.parse({
        ...scenario,
        secrets: [
          { secret_id: "session", environment_variable: "REA_TEST_SESSION" },
        ],
      }),
      { REA_TEST_SESSION: secret },
    );
    if (!resolved.ok) throw resolved.error;
    const secrets = resolved.value;
    const reported = new URL(
      `https://app.example.test/api?t=${encodeURI(secret)}`,
    ).href;
    expect(reported).toBe("https://app.example.test/api?t=pass%0A%20word/1");
    expect(secrets.sanitizeUrl(reported).url).not.toContain("pass%0A%20word/1");
    expect(secrets.redact(`GET ${reported}`)).not.toContain("pass%0A%20word/1");
  });

  it("redacts multiple occurrences, longest-match overlaps, percent case escapes, and reconstructed secrets", () => {
    const resolved = BrowserScenarioSecrets.resolve(
      browserScenarioSchema.parse({
        browser: { mode: "launch", executable_path: "/fixture/chrome" },
        start_url: { url: "https://example.test/" },
        secrets: [
          { secret_id: "short", environment_variable: "SHORT_SECRET" },
          { secret_id: "long", environment_variable: "LONG_SECRET" },
          { secret_id: "pct", environment_variable: "PCT_SECRET" },
          { secret_id: "outer", environment_variable: "OUTER_SECRET" },
        ],
        actions: [
          {
            step_id: "save",
            action: "request",
            method: "GET",
            path: "/value",
            save: [{ name: "token", json_pointer: "/token", secret: true }],
          },
        ],
      }),
      {
        SHORT_SECRET: "alpha-secret",
        LONG_SECRET: "alpha-secret-extended",
        PCT_SECRET: "tok/en",
        OUTER_SECRET: "pre[REDACTED:short]post",
      },
    );
    if (!resolved.ok) throw resolved.error;
    const secrets = resolved.value;

    const clean = "nothing-sensitive-present&foo=bar";
    expect(secrets.redact(clean)).toBe(clean);

    const multi =
      "first=alpha-secret&second=alpha-secret-extended&url=tok%2fen&upper=tok%2Fen";
    const redactedMulti = secrets.redact(multi);
    expect(redactedMulti).toBe(
      "first=[REDACTED:short]&second=[REDACTED:long]&url=[REDACTED:pct]&upper=[REDACTED:pct]",
    );

    const sanitized = secrets.sanitizeUrl(
      "https://example.test/?q=tok%2Fen&long=alpha-secret-extended",
    );
    expect(sanitized.redacted).toBe(true);
    expect(sanitized.url).not.toContain("tok");
    expect(sanitized.url).not.toContain("alpha-secret");

    expect(secrets.redact("prealpha-secretpost")).toBe("");
  });
});

describe("browser scenario literal credentials", () => {
  const literalScenario = (
    retain: boolean,
    authorization = "fixture-bearer-token",
    prefix?: string,
  ) =>
    browserScenarioSchema.parse({
      browser: { mode: "launch", executable_path: "/fixture/chrome" },
      start_url: { url: "https://example.test/" },
      retain_literal_credentials: retain,
      actions: [
        {
          step_id: "call",
          action: "request",
          method: "GET",
          path: "/api",
          headers: [
            {
              name: "Authorization",
              ...(prefix === undefined ? {} : { prefix }),
              value: { source: "literal", value: authorization },
            },
          ],
        },
      ],
      storage: {
        cookies: [
          {
            name: "session",
            value: { source: "literal", value: "fixture-session-value" },
            destination: { url: "https://example.test/" },
            http_only: true,
            secure: true,
            same_site: "Lax",
          },
        ],
      },
    });

  it("redacts inline credentials from captured text like declared secrets", () => {
    const resolved = BrowserScenarioSecrets.resolve(literalScenario(false), {});
    if (!resolved.ok) throw resolved.error;
    const echoed = "echo fixture-bearer-token and fixture-session-value";
    const redacted = resolved.value.redact(echoed);
    expect(redacted).not.toContain("fixture-bearer-token");
    expect(redacted).not.toContain("fixture-session-value");
    expect(redacted).toContain("[REDACTED:literal:call.authorization]");
  });

  it("redacts the trimmed spelling fetch sends for a padded inline credential", () => {
    const resolved = BrowserScenarioSecrets.resolve(
      literalScenario(false, " Bearer fixture-bearer-token\t"),
      {},
    );
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.redact("echo Bearer fixture-bearer-token.")).toBe(
      "echo [REDACTED:literal:call.authorization].",
    );
  });

  it("redacts a credential carried by the header prefix", () => {
    const resolved = BrowserScenarioSecrets.resolve(
      literalScenario(false, "", "Bearer fixture-prefix-token"),
      {},
    );
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.redact("echo Bearer fixture-prefix-token.")).toBe(
      "echo [REDACTED:literal:call.authorization].",
    );
  });

  it("redacts both the sent header and the bare token behind a prefix", () => {
    const resolved = BrowserScenarioSecrets.resolve(
      literalScenario(false, "fixture-bare-token", "Bearer "),
      {},
    );
    if (!resolved.ok) throw resolved.error;
    expect(
      resolved.value.redact(
        "header Bearer fixture-bare-token; body fixture-bare-token.",
      ),
    ).toBe(
      "header [REDACTED:literal:call.authorization]; body [REDACTED:literal:call.authorization.value].",
    );
  });

  it("leaves inline credentials visible when the caller retains them", () => {
    const resolved = BrowserScenarioSecrets.resolve(literalScenario(true), {});
    if (!resolved.ok) throw resolved.error;
    const echoed = "echo fixture-bearer-token";
    expect(resolved.value.redact(echoed)).toBe(echoed);
  });
});
