import { describe, expect, it } from "vitest";
import {
  buildSupportReport,
  redactSupportText,
  supportReportSchema,
  type SupportReportInput,
} from "./supportReport.js";

const privateText = [
  "C:\\Users\\alice\\secret-project\\app.exe",
  "\\\\host\\share\\secret-project\\app.exe",
  "/Users/alice/projects/secret",
  "/home/alice/.local/bin/ghidra",
  "/tmp/private-project",
  "/var/folders/private-cache",
  "alice",
  "Bearer eyJhbGciOi...",
  "Basic Zm9vOmJhcg==",
  "ghp_1234567890abcdef1234567890abcdef1234",
  "OPENAI_API_KEY=sk-test1234567890abcdef",
  "sk-test1234567890abcdef",
  "AIzaSyPrivateApiKey",
  "token=supersecret",
  "secret=supersecret",
  "password=hunter2",
  "api_key=supersecret",
  "https://alice:hunter2@proxy.internal/api",
  "some-arbitrary-env-value",
];

const input = {
  generatedAt: "2026-01-01T00:00:00.000Z",
  rea: { version: "7.1.0", sdk: { server: "2.4.0", extra: "supersecret" } },
  runtime: {
    name: "node",
    version: "24.24.0",
    platform: "win32",
    arch: "x64",
    os_release: "10.0.26100",
  },
  requestedChecks: { clients: ["claude"], providers: ["ghidra"], skill: false },
  clients: [
    { client: "claude", state: privateText.join(" ") },
    { client: "other", state: "aligned" },
  ],
  providers: [
    {
      id: "ghidra",
      available: true,
      providerVersion: "12.1.2",
      checks: [{ name: "java", ok: true, classification: "healthy" }],
    },
    { id: "ida", available: true },
  ],
} as const satisfies SupportReportInput;

describe("support report projection", () => {
  it("keeps selected statuses, versions and a strict versioned envelope", () => {
    const report = buildSupportReport(input);
    expect(report.schema).toBe("rea.support_report");
    expect(report.schema_version).toBe(1);
    expect(report.generated_at).toBe(input.generatedAt);
    expect(report.runtime).toEqual(input.runtime);
    expect(report.rea.sdk).toEqual({ server: "2.4.0" });
    expect(report.checks).toEqual({
      clients: [{ client: "claude", state: "unknown" }],
      providers: [
        {
          id: "ghidra",
          available: true,
          version: "12.1.2",
          checks: [{ name: "java", ok: true, classification: "healthy" }],
        },
      ],
    });
    expect(report.redaction).toEqual({
      applied: true,
      omitted_by_default: [
        "environment",
        "target_paths",
        "credentials",
        "usernames",
        "private_paths",
      ],
    });
    expect(
      supportReportSchema.parse(JSON.parse(JSON.stringify(report))),
    ).toEqual(report);
    expect(
      supportReportSchema.safeParse({ ...report, environment: {} }).success,
    ).toBe(false);
    expect(
      supportReportSchema.safeParse({
        ...report,
        runtime: { ...report.runtime, path: "private" },
      }).success,
    ).toBe(false);
    expect(
      supportReportSchema.safeParse({
        ...report,
        checks: { ...report.checks, skill: { state: "aligned" } },
      }).success,
    ).toBe(false);
  });

  it.each(privateText)("drops private diagnostic text %s", (secret) => {
    const contaminated = {
      ...input,
      username: "alice",
      homeDirectory: "C:\\Users\\alice",
      environment: { ARBITRARY_VARIABLE: "some-arbitrary-env-value" },
      requestedChecks: {
        ...input.requestedChecks,
        skill: true,
        target: secret,
      },
      skillState: secret,
      runtime: { ...input.runtime, os_release: secret, target: secret },
      rea: { version: secret, sdk: { server: secret }, environment: secret },
      providers: [
        {
          id: "ghidra",
          available: null,
          providerVersion: "12.0 " + secret,
          registrationEnvironment: { OTHER: secret },
          checks: [
            {
              name: secret,
              ok: false,
              classification: secret,
              detail: secret,
              details: { secret },
              remediation: secret,
            },
          ],
        },
      ],
    };
    const report = buildSupportReport(contaminated);
    const json = JSON.stringify(report);
    expect(json).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(json).not.toMatch(
      /alice|hunter2|secret-project|supersecret|proxy\.internal|ARBITRARY_VARIABLE|some-arbitrary-env-value/u,
    );
    expect(report.checks.providers).toEqual([
      {
        id: "ghidra",
        available: null,
        version: "[redacted]",
        checks: [{ name: "unknown", ok: false, classification: "unknown" }],
      },
    ]);
    expect(report.checks.skill?.state).toBe("unknown");
    expect(supportReportSchema.parse(JSON.parse(json))).toEqual(report);
  });

  it("suppresses even version-shaped caller values", () => {
    expect(redactSupportText("12.3", { environment: { ANY: "12.3" } })).toBe(
      "[redacted]",
    );
    expect(redactSupportText("12.3", { username: "12.3" })).toBe("[redacted]");
    expect(redactSupportText("12.3", { homeDirectory: "12.3" })).toBe(
      "[redacted]",
    );
    expect(redactSupportText("6.8.0-31-generic")).toBe("6.8.0-31-generic");
  });
});
