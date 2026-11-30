import { describe, expect, it } from "vitest";

import {
  SUPPORT_REPORT_SCHEMA_VERSION,
  collectSupportReportRedactionContext,
  createSupportReportRedactor,
} from "./supportReport.js";

describe("supportReport redaction", () => {
  it("redacts representative credentials, tokens, headers, and URL secrets", () => {
    const githubPat = "ghp_1234567890abcdefghijklmnop";
    const fineGrainedPat = "github_pat_1234567890abcdefghijklmnop";
    const openaiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const anthropicKey = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const slackToken = "xoxb-1234567890-abcdef123456";
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const customSecret = "opaque-custom-env-value-998877";
    const pem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";

    const context = collectSupportReportRedactionContext({
      environment: {
        CUSTOM_API_TOKEN: customSecret,
        UNRELATED_ENV: "arbitrary-ambient-value-not-collected",
      },
    });
    const redactor = createSupportReportRedactor(context);

    const sample = [
      `GitHub=${githubPat} fine=${fineGrainedPat}`,
      `AI=${openaiKey} ${anthropicKey}`,
      `AWS=${awsKey} Slack=${slackToken}`,
      `Authorization: Bearer ${jwt}`,
      `Cookie: session=topsecretcookievalue`,
      `URL=https://alice:hunter2@internal.corp.example:8443/mcp?token=querytok99&api_key=qkey88`,
      `password="my-literal-pass" custom=${customSecret}`,
      pem,
    ].join("\n");

    const redacted = redactor.redactText(sample);
    for (const secret of [
      githubPat,
      fineGrainedPat,
      openaiKey,
      anthropicKey,
      awsKey,
      slackToken,
      jwt,
      customSecret,
      "topsecretcookievalue",
      "hunter2",
      "querytok99",
      "qkey88",
      "my-literal-pass",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("[REDACTED_KEY]");
  });

  it("redacts local/target paths, home directories, usernames, and hostnames while preserving public docs and schema version", () => {
    const context = collectSupportReportRedactionContext({
      homeDirectory: "/Users/alice_dev",
      currentWorkingDirectory: "/Users/alice_dev/My Private Workspace",
      temporaryDirectory: "/var/folders/zz/rea-temp",
      username: "alice_dev",
      hostname: "alice-workstation.local",
      environment: {
        HOME: "/Users/alice_dev",
        USER: "alice_dev",
        GHIDRA_INSTALL_DIR: "/opt/corp/ghidra 11.2",
        HOPPER_LAUNCHER_PATH:
          "/Users/alice_dev/Applications/Hopper Disassembler.app/Contents/MacOS/hopper",
      },
    });
    const redactor = createSupportReportRedactor(context);

    const input = [
      `Schema ${SUPPORT_REPORT_SCHEMA_VERSION} on darwin arm64 (node 24.22.1).`,
      `Failed target /corp/secret-client/bin/payload.elf and C:\\Users\\alice_dev\\Secret\\app.exe and \\\\fileserver\\eng\\fw.bin.`,
      `Config ~/private/rea.json and file:///Users/alice_dev/Desktop/sample.dmg.`,
      `Workspace /Users/alice_dev/My Private Workspace/build failed for alice_dev on alice-workstation.local.`,
      `Configured /opt/corp/ghidra 11.2/support/analyzeHeadless.`,
      `See docs/providers/ida-provider.md or https://github.com/morluto/rea/issues.`,
    ].join(" ");

    const redacted = redactor.redactText(input);
    for (const privateValue of [
      "alice_dev",
      "alice-workstation.local",
      "secret-client",
      "payload.elf",
      "Secret",
      "app.exe",
      "fileserver",
      "fw.bin",
      "private/rea.json",
      "sample.dmg",
      "My Private Workspace",
      "/opt/corp/ghidra",
    ]) {
      expect(redacted).not.toContain(privateValue);
    }
    expect(redacted).toContain(SUPPORT_REPORT_SCHEMA_VERSION);
    expect(redacted).toContain("darwin arm64 (node 24.22.1)");
    expect(redacted).toContain("docs/providers/ida-provider.md");
    expect(redacted).toContain("https://github.com/morluto/rea/issues");
  });

  it("drops sensitive and path keys from detail records while keeping and redacting safe facts", () => {
    const redactor = createSupportReportRedactor(
      collectSupportReportRedactionContext({
        homeDirectory: "/home/bob_analyst",
        username: "bob_analyst",
      }),
    );

    const sanitized = redactor.redactDetails({
      runtime: "node",
      version: "24.22.1",
      scope: "user",
      path: "/home/bob_analyst/.codex/config.toml",
      config_path: "/home/bob_analyst/.codex/config.toml",
      jar_path: "/home/bob_analyst/jadx.jar",
      token: "ghp_1234567890abcdefghijklmnop",
      headers: { authorization: "Bearer supersecrettoken12345" },
      environment: { SECRET_KEY: "should-never-appear" },
      reason:
        "Invalid file at /home/bob_analyst/secret/target.bin for bob_analyst",
      nested: {
        free_bytes: 1024,
        target_path: "/corp/target.bin",
      },
    });

    expect(sanitized).toEqual({
      runtime: "node",
      version: "24.22.1",
      scope: "user",
      reason: "Invalid file at [REDACTED_PATH] for [REDACTED_USER]",
      nested: {
        free_bytes: 1024,
      },
    });
  });

  it("does not corrupt safe report vocabulary when username matches a common word", () => {
    const redactor = createSupportReportRedactor({
      homeDirectory: "/home/node",
      usernames: ["node", "a"],
    });
    const text = "node 24.22.1 healthy at /home/node/secret.bin";
    const redacted = redactor.redactText(text);
    expect(redacted).toBe("node 24.22.1 healthy at [REDACTED_PATH]");
  });
});
