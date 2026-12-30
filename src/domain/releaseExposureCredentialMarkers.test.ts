import { describe, expect, it } from "vitest";

import { scanCredentialMarkers } from "./releaseExposureCredentialMarkers.js";

const PLANTED = "release-exposure-planted-secret-7c2e9a";
const AWS_KEY = "AKIAPLANT9EXPOSUREXX";

describe("release exposure credential markers", () => {
  it("reports rule id and location without the matched bytes", () => {
    const scan = scanCredentialMarkers(
      [
        "-----BEGIN PRIVATE KEY-----",
        PLANTED,
        "-----END PRIVATE KEY-----",
        `token ${AWS_KEY}`,
        "github_pat_11AAAAAABBBBCCCCDDDDEE",
        "ordinary configuration",
      ].join("\n"),
      "resources/config.txt",
    );
    expect(scan.hits.map((hit) => hit.rule_id)).toEqual([
      "pem.private_key",
      "aws.access_key_id",
      "github.fine_grained_pat",
    ]);
    expect(scan.hits.map((hit) => hit.line)).toEqual([1, 4, 5]);
    const serialized = JSON.stringify(scan);
    expect(serialized).not.toContain(PLANTED);
    expect(serialized).not.toContain(AWS_KEY);
    expect(serialized).not.toContain("github_pat_11AAAAAABBBBCCCCDDDDEE");
    expect(serialized).not.toContain("BEGIN PRIVATE KEY");
  });

  it.each(["DSA PRIVATE KEY", "ENCRYPTED PRIVATE KEY"])(
    "reports a shipped %s without serializing the header or body",
    (label) => {
      const header = `-----BEGIN ${label}-----`;
      const path = "resources/key.pem";
      const scan = scanCredentialMarkers(
        [header, PLANTED, `-----END ${label}-----`].join("\n"),
        path,
      );
      expect(scan.hits).toEqual([
        { rule_id: "pem.private_key", path, line: 1 },
      ]);
      const serialized = JSON.stringify(scan);
      expect(serialized).not.toContain(header);
      expect(serialized).not.toContain(PLANTED);
    },
  );

  it("counts hits past the storage cap without retaining them", () => {
    const line = "npm_" + "a".repeat(36);
    const scan = scanCredentialMarkers(
      Array.from({ length: 40 }, () => line).join("\n"),
      "tokens.txt",
    );
    expect(scan.hits).toHaveLength(32);
    expect(scan.omitted_hits).toBe(8);
    expect(JSON.stringify(scan)).not.toContain(line);
  });
});

describe("release exposure credential marker boundaries", () => {
  const GOOGLE_KEY = `AIza${"A".repeat(34)}-`;
  const GITLAB_PAT = `glpat-${"a".repeat(19)}-`;
  const SLACK_TOKEN = `xoxb-${"a".repeat(9)}-`;

  const ruleIds = (text: string) =>
    scanCredentialMarkers(text, "config.json").hits.map((hit) => hit.rule_id);

  it.each([
    ["google.api_key", GOOGLE_KEY],
    ["gitlab.pat", GITLAB_PAT],
    ["slack.token", SLACK_TOKEN],
  ])("reports a %s that ends in a hyphen", (ruleId, token) => {
    expect(ruleIds(JSON.stringify({ token }))).toEqual([ruleId]);
    expect(ruleIds(`${token} next`)).toEqual([ruleId]);
    expect(ruleIds(token)).toEqual([ruleId]);
  });

  it("reports a full-length GitHub refresh token", () => {
    const refreshToken = `ghr_${"a".repeat(76)}`;
    expect(ruleIds(JSON.stringify({ token: refreshToken }))).toEqual([
      "github.refresh_token",
    ]);
    expect(ruleIds(`ghr_${"a".repeat(36)}`)).toEqual([]);
    expect(ruleIds(`gho_${"a".repeat(36)}`)).toEqual(["github.token"]);
  });

  it("reports both GitHub App installation token formats", () => {
    const stateless = `ghs_${"1".repeat(7)}_${[
      `eyJ${"a".repeat(33)}`,
      `eyJ${"b".repeat(300)}`,
      `${"c".repeat(170)}-`,
    ].join(".")}`;
    for (const token of [`ghs_${"a".repeat(36)}`, stateless]) {
      expect(ruleIds(token)).toEqual(["github.token"]);
      expect(ruleIds(JSON.stringify({ token }))).toEqual(["github.token"]);
      expect(ruleIds(`https://x-access-token:${token}@github.com`)).toEqual([
        "github.token",
      ]);
    }
    expect(
      JSON.stringify(scanCredentialMarkers(stateless, "config.json")),
    ).not.toContain("ghs_");
  });

  it.each([
    "ghs_APPID_JWT",
    `ghs_${"installation_token_".repeat(6)}`,
    `ghs_config.${"section-name.".repeat(6)}value`,
    `ghs_1234567_${"a".repeat(80)}`,
    `ghs_1234567_eyJ${"a".repeat(8)}`,
    `my_ghs_1234567_eyJ${"a".repeat(80)}`,
    `gho_1234567_eyJ${"a".repeat(80)}`,
    `ghs_${"a".repeat(37)}`,
  ])("ignores text outside both GitHub token formats: %s", (text) => {
    expect(ruleIds(text)).toEqual([]);
  });

  it("keeps a Google API key to its exact length", () => {
    expect(ruleIds(`${GOOGLE_KEY}-`)).toEqual([]);
    expect(ruleIds(`${GOOGLE_KEY}A`)).toEqual([]);
    expect(ruleIds(`AIza${"A".repeat(35)}-suffix`)).toEqual([]);
  });

  it("reports Stripe live secret, restricted, and organization keys without exposing them", () => {
    const tokens = [
      `sk_live_${"a".repeat(24)}`,
      `rk_live_${"a".repeat(24)}`,
      `sk_org_live_${"a".repeat(24)}`,
    ];
    for (const token of tokens) {
      expect(ruleIds(token)).toEqual(["stripe.live_secret"]);
      expect(ruleIds(JSON.stringify({ token }))).toEqual([
        "stripe.live_secret",
      ]);
      expect(
        JSON.stringify(scanCredentialMarkers(token, "config.json")),
      ).not.toContain(token);
    }
  });

  it.each([
    `sk_test_${"a".repeat(24)}`,
    `rk_test_${"a".repeat(24)}`,
    `sk_org_test_${"a".repeat(24)}`,
    `rk_org_live_${"a".repeat(24)}`,
    `sk_org_live_${"a".repeat(15)}`,
    `my_sk_org_live_${"a".repeat(24)}`,
    `sk_org_live_${"a".repeat(24)}_suffix`,
  ])("ignores non-live or invalid Stripe key formats: %s", (text) => {
    expect(ruleIds(text)).toEqual([]);
  });
});
