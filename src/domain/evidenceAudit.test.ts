import { describe, expect, it } from "vitest";

import {
  auditEvidenceBundle,
  evidenceAuditFindingSchema,
  evidenceAuditResultSchema,
} from "./evidenceAudit.js";
import { createEvidence, withEvidenceCallerInputPath } from "./evidence.js";
import { ghidraFunctionDossier } from "./ghidraValues.fixture.js";
import type { JsonValue } from "./jsonValue.js";
import { createEvidenceBundle } from "./evidenceBundle.js";
import { unknownTarget } from "./targetIdentity.js";
import {
  createResidualUnknown,
  recordUnknownInputSchema,
  updateResidualUnknown,
} from "./residualUnknown.js";

const PROVIDER = { id: "fixture", name: "Fixture", version: "1" } as const;
const SUBJECT = {
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  format: "file",
} as const;
const record = (result: JsonValue) =>
  createEvidence(unknownTarget("not-observed"), PROVIDER, {
    operation: "observe",
    parameters: {},
    result,
    confidence: "observed",
    authority: "shipped-artifact",
  });

const unknown = (question: string) =>
  createResidualUnknown(
    recordUnknownInputSchema.parse({
      question,
      severity: "low",
      domain: "audit",
      supporting_evidence_ids: [],
      contradicting_evidence_ids: [],
      required_authority: "shipped-artifact",
      required_confidence: "observed",
      required_environment: null,
      recommended_probes: [],
      relationships: [],
    }),
    "ev_" + "0".repeat(64),
    null,
  );

describe("evidence bundle audit", () => {
  it("reports no findings for a clean bundle", () => {
    const bundle = createEvidenceBundle([
      record({ observed: { address: "0x1000", name: "main" } }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(evidenceAuditResultSchema.parse(result)).toMatchObject({
      findings: [],
      failures: 0,
      warnings: 0,
      scanned_records: 1,
      scanned_unknowns: 0,
    });
  });

  it("flags leaked bearer tokens as failures without printing them", () => {
    const token = "Bearer abc123def456ghi789";
    const bundle = createEvidenceBundle([record({ header: token })]);
    const result = auditEvidenceBundle(bundle);
    expect(result.failures).toBe(1);
    const finding = result.findings[0]!;
    expect(finding.rule_id).toBe("credential-bearer-token");
    expect(finding.pointer).toBe("/normalized_result/header");
    expect(finding.matched_length).toBeGreaterThan(0);
    expect(finding.matched_hash_prefix).toMatch(/^[0-9a-f]{8}$/);
    // The matched value itself must never appear in the report.
    expect(JSON.stringify(result)).not.toContain("abc123def456ghi789");
  });

  it("flags leaked GitHub tokens and AWS access key IDs", () => {
    const bundle = createEvidenceBundle([
      record({
        github: "ghp_" + "a".repeat(36),
        aws: "AKIA" + "B".repeat(16),
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.failures).toBe(2);
    expect(result.findings.map((finding) => finding.rule_id).sort()).toEqual([
      "credential-aws-access-key-id",
      "credential-github-token",
    ]);
  });

  it("flags home directory paths and artifact paths as warnings", () => {
    const bundle = createEvidenceBundle([
      record({ note: "cached at /Users/alice/Downloads/prog.exe" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(1);
    expect(result.findings[0]!.rule_id).toBe("local-path-posix-home");
    expect(JSON.stringify(result)).not.toContain("alice");
  });

  it("flags environment host identifiers as warnings", () => {
    const host = createEvidence(
      {
        path: "/tmp/prog.elf",
        sha256: "a".repeat(64),
        format: "elf",
        architecture: "x86_64",
      },
      PROVIDER,
      {
        operation: "observe",
        parameters: {},
        result: { ok: true },
        confidence: "observed",
        authority: "shipped-artifact",
        environment: {
          id: "alink-macbook",
          platform: "darwin",
          architecture: "arm64",
          isolation: "none",
        },
      },
    );
    const bundle = createEvidenceBundle([host]);
    const result = auditEvidenceBundle(bundle);
    expect(result.warnings).toBeGreaterThanOrEqual(1);
    const hostFinding = result.findings.find(
      (finding) => finding.rule_id === "environment-host-id",
    );
    expect(hostFinding?.pointer).toBe("/environment/id");
  });

  it("audits residual unknown questions for credentials", () => {
    const bundle = createEvidenceBundle(
      [record({ ok: true })],
      [unknown("why does the client send Bearer abc123def456ghi789xyz")],
    );
    const result = auditEvidenceBundle(bundle);
    expect(result.scanned_unknowns).toBe(1);
    expect(result.failures).toBe(1);
    expect(result.findings[0]!.rule_id).toBe("credential-bearer-token");
    expect(JSON.stringify(result)).not.toContain("abc123def456ghi789xyz");
  });

  it("keeps unknown revisions distinguishable in evidence_id", () => {
    const first = unknown(
      "why does the client send Bearer abc123def456ghi789xyz",
    );
    const second = updateResidualUnknown(
      first,
      {
        ...recordUnknownInputSchema.parse({
          question: first.question,
          severity: "low",
          domain: "audit",
          supporting_evidence_ids: [],
          contradicting_evidence_ids: [],
          required_authority: "shipped-artifact",
          required_confidence: "observed",
          required_environment: null,
          recommended_probes: [],
          relationships: [],
        }),
        unknown_id: first.unknown_id,
        expected_revision: 1,
        status: "investigating",
        resolution: null,
      },
      "ev_" + "0".repeat(64),
    );
    const result = auditEvidenceBundle(
      createEvidenceBundle([record({ ok: true })], [first, second]),
    );
    const ids = result.findings.map(({ evidence_id }) => evidence_id);
    expect(ids).toEqual([`${first.unknown_id}@r1`, `${first.unknown_id}@r2`]);
  });

  it("sorts findings deterministically and validates the finding shape", () => {
    const bundle = createEvidenceBundle([
      record({ a: "/Users/zoe/tmp/x", b: "AKIA" + "C".repeat(16) }),
      record({ c: "/home/bob/data" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    for (const finding of result.findings) {
      expect(() => evidenceAuditFindingSchema.parse(finding)).not.toThrow();
    }
    const keys = result.findings.map(
      ({ evidence_id, pointer }) => `${evidence_id}:${pointer}`,
    );
    expect([...keys].sort()).toEqual(keys);
  });

  it("reports its limitations on every result", () => {
    const result = auditEvidenceBundle(createEvidenceBundle([]));
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.limitations)).toContain("safe to publish");
  });
});

describe("evidence bundle audit leak rules", () => {
  it("does not flag header names that were already redacted", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [{ name: "Authorization", value: null, redacted: true }],
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.findings).toEqual([]);
    expect(result.failures).toBe(0);
  });

  it("still flags a header whose value was not redacted", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [{ name: "Authorization", value: "secret-token-value" }],
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.failures).toBe(1);
    expect(result.findings[0]!.rule_id).toBe("credential-header-value");
    expect(result.findings[0]!.pointer).toBe(
      "/normalized_result/headers/0/value",
    );
  });

  it("flags nested browser Authorization literal values", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [
          {
            name: "Authorization",
            value: { source: "literal", value: "opaque-token-value" },
            prefix: "Bearer ",
          },
        ],
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.failures).toBe(1);
    expect(result.findings[0]!.rule_id).toBe("credential-header-value");
    expect(result.findings[0]!.pointer).toBe(
      "/normalized_result/headers/0/value/value",
    );
  });

  it("does not flag ordinary nested browser headers", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [
          {
            name: "Content-Type",
            value: { source: "literal", value: "application/json" },
          },
        ],
      }),
    ]);
    expect(auditEvidenceBundle(bundle).findings).toEqual([]);
  });

  it("does not flag a nested header already saved as a redaction marker", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [
          {
            name: "Authorization",
            value: {
              source: "literal",
              value: "[REDACTED:literal:step-1.authorization]",
            },
            prefix: "Bearer ",
          },
        ],
      }),
    ]);
    expect(auditEvidenceBundle(bundle).findings).toEqual([]);
  });

  it("still flags a real credential wrapped in a redaction marker", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [
          {
            name: "Authorization",
            value: {
              source: "literal",
              value:
                "[REDACTED:ghp_0123456789abcdefFEDCBA0123456789abcdefFEDCBA]",
            },
            prefix: "Bearer ",
          },
        ],
      }),
    ]);
    const rules = auditEvidenceBundle(bundle).findings.map((f) => f.rule_id);
    expect(rules).toContain("credential-header-value");
    expect(rules).toContain("credential-github-token");
  });

  it("does not flag the bare REA redaction fallback marker", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [
          {
            name: "Authorization",
            value: { source: "literal", value: "[REDACTED]" },
            prefix: "Bearer ",
          },
        ],
      }),
    ]);
    expect(auditEvidenceBundle(bundle).findings).toEqual([]);
  });

  it("scans a marker-shaped value for credentials before trusting it", () => {
    const bundle = createEvidenceBundle([
      record({
        headers: [
          {
            name: "Authorization",
            value: {
              source: "literal",
              value: "[REDACTED:Bearer abc123def456ghi789]",
            },
            prefix: "Bearer ",
          },
        ],
      }),
    ]);
    const rules = auditEvidenceBundle(bundle).findings.map((f) => f.rule_id);
    expect(rules).toContain("credential-header-value");
    expect(rules).toContain("credential-bearer-token");
  });

  it("does not flag a redaction marker outside a credential header", () => {
    const bundle = createEvidenceBundle([
      record({ note: "[REDACTED:literal:step-1.note]" }),
    ]);
    expect(auditEvidenceBundle(bundle).findings).toEqual([]);
  });

  it("audits subject paths and caller parameters, not just results", () => {
    const withSubject = createEvidence(
      {
        path: "/Users/zhangsan/Downloads/prog.elf",
        sha256: "a".repeat(64),
        format: "elf",
        architecture: "x86_64",
      },
      PROVIDER,
      {
        operation: "observe",
        parameters: { token: "ghp_" + "a".repeat(36) },
        result: { ok: true },
        confidence: "observed",
        authority: "shipped-artifact",
      },
    );
    const result = auditEvidenceBundle(createEvidenceBundle([withSubject]));
    const pointers = result.findings.map((finding) => finding.pointer);
    expect(pointers).toContain("/subject/local_path");
    expect(pointers).toContain("/parameters/token");
    expect(
      result.findings.some(
        (finding) => finding.rule_id === "credential-github-token",
      ),
    ).toBe(true);
  });

  it("flags every owned subject local path", () => {
    const withSubject = createEvidence(
      {
        path: "/workspace/acme/program",
        sha256: "b".repeat(64),
        format: "elf",
        architecture: "x86_64",
      },
      PROVIDER,
      {
        operation: "observe",
        parameters: {},
        result: { ok: true },
        confidence: "observed",
        authority: "shipped-artifact",
      },
    );
    const result = auditEvidenceBundle(createEvidenceBundle([withSubject]));
    expect(result.findings).toEqual([
      expect.objectContaining({
        rule_id: "local-path-subject",
        pointer: "/subject/local_path",
      }),
    ]);
  });

  it("flags the top-level caller input path", () => {
    const withCallerPath = withEvidenceCallerInputPath(
      record({ ok: true }),
      "/Users/alice/private.bin",
    );
    const result = auditEvidenceBundle(createEvidenceBundle([withCallerPath]));
    expect(result.findings).toEqual([
      expect.objectContaining({
        rule_id: "local-path-caller-input",
        pointer: "/caller_input_path",
      }),
    ]);
  });

  it("limits decompiled-payload warnings to pseudocode-owning fields", () => {
    const decompiled = createEvidence(SUBJECT, PROVIDER, {
      operation: "procedure_pseudo_code",
      parameters: { address: "0x1000" },
      result: {
        status: "ok",
        pseudocode: "int main(void) { return 0; }",
      },
      confidence: "observed",
      authority: "shipped-artifact",
    });
    const result = auditEvidenceBundle(createEvidenceBundle([decompiled]));
    const pointers = result.findings
      .filter((finding) => finding.rule_id === "decompiled-payload")
      .map((finding) => finding.pointer);
    // Only the typed pseudocode field owns decompiler text; the sibling
    // status string must not produce a decompiled-payload warning.
    expect(pointers).toEqual(["/normalized_result/pseudocode"]);
  });

  it("flags analyze_function dossier pseudocode as decompiled payload", () => {
    const analyzed = createEvidence(SUBJECT, PROVIDER, {
      operation: "analyze_function",
      parameters: { address: "0x1000" },
      result: ghidraFunctionDossier(),
      confidence: "observed",
      authority: "shipped-artifact",
    });
    const result = auditEvidenceBundle(createEvidenceBundle([analyzed]));
    const pointers = result.findings
      .filter((finding) => finding.rule_id === "decompiled-payload")
      .map((finding) => finding.pointer);
    expect(pointers).toEqual(["/normalized_result/pseudocode"]);
  });

  it("flags selected objdump disassembly stdout as decompiled payload", () => {
    const observed = createEvidence(SUBJECT, PROVIDER, {
      operation: "inspect_with_objdump",
      parameters: { operation: "disassemble", path: "/tmp/program" },
      result: {
        stdout: "  1000:\tret\n",
        stderr: "",
        exit_code: 0,
        signal: null,
        output_truncated: false,
        completion_status: "complete",
        artifact_sha256_after: "a".repeat(64),
        artifact_changed: false,
      },
      confidence: "observed",
      authority: "shipped-artifact",
    });
    const result = auditEvidenceBundle(createEvidenceBundle([observed]));
    const pointers = result.findings
      .filter((finding) => finding.rule_id === "decompiled-payload")
      .map((finding) => finding.pointer);
    expect(pointers).toEqual(["/normalized_result/stdout"]);
  });

  it("flags JEB decompiled item text as decompiled payload", () => {
    const decompiled = createEvidence(SUBJECT, PROVIDER, {
      operation: "decompile_jeb_item",
      parameters: { item_address: "0x1000", item_kind: "method" },
      result: {
        engine: {
          name: "jeb",
          version: "1",
          endpoint: "tcp://127.0.0.1:fixture",
          gui_client: false,
        },
        unit_path: null,
        item_address: "0x1000",
        item_kind: "method",
        text: "int main(void) { return 0; }",
      },
      confidence: "observed",
      authority: "shipped-artifact",
    });
    const result = auditEvidenceBundle(createEvidenceBundle([decompiled]));
    const pointers = result.findings
      .filter((finding) => finding.rule_id === "decompiled-payload")
      .map((finding) => finding.pointer);
    expect(pointers).toEqual(["/normalized_result/text"]);
  });

  it("matches non-ASCII home directory names", () => {
    const bundle = createEvidenceBundle([
      record({ note: "dumped to /Users/张三/Desktop/out.bin" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.findings[0]!.rule_id).toBe("local-path-posix-home");
    expect(JSON.stringify(result)).not.toContain("张三");
  });

  it("redacts a credential used as an object key instead of printing it", () => {
    const secretKey = "ghp_" + "b".repeat(36);
    const bundle = createEvidenceBundle([
      record({ [secretKey]: "dumped to /Users/alice/Desktop/out.bin" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(JSON.stringify(result)).not.toContain(secretKey);
    // The key itself is now scanned too: a credential-shaped key is reported
    // (at the parent pointer) even when its value is clean of that pattern.
    const secretFinding = result.findings.find(
      (finding) =>
        finding.rule_id === "credential-github-token" &&
        finding.pointer === "/normalized_result",
    );
    expect(secretFinding).toBeDefined();
    const valueFinding = result.findings.find((finding) =>
      /^\/normalized_result\/<key#1>$/.test(finding.pointer),
    );
    expect(valueFinding).toBeDefined();
  });

  it("uses numbered placeholders for private home-path keys", () => {
    const homePath = "/Users/alice/private";
    const bundle = createEvidenceBundle([
      record({
        [homePath]: { stdout: "Bearer abc123def456ghi789" },
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    const childFinding = result.findings.find(
      (finding) => finding.rule_id === "credential-bearer-token",
    );
    expect(childFinding?.pointer).toBe("/normalized_result/<key#1>/stdout");
    expect(JSON.stringify(result)).not.toContain(homePath);
  });

  it("numbers private keys bundle-wide, not per record", () => {
    // The same private key keeps one placeholder across records, and two
    // different keys never share one: a reader must be able to tell whether
    // two findings sit under the same directory.
    const bundle = createEvidenceBundle([
      record({
        "/Users/alice/private": { stdout: "Bearer aaa111bbb222ccc333" },
      }),
      record({
        "/Users/carol/secret": { stdout: "Bearer ddd444eee555fff666" },
        "/Users/alice/private": { stdout: "Bearer eee777fff888ggg999" },
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    const pointers = result.findings
      .filter((finding) => finding.rule_id === "credential-bearer-token")
      .map((finding) => finding.pointer);
    expect(pointers).toEqual([
      "/normalized_result/<key#1>/stdout",
      "/normalized_result/<key#1>/stdout",
      "/normalized_result/<key#2>/stdout",
    ]);
  });

  it("omits hash prefixes for low-entropy matches", () => {
    const bundle = createEvidenceBundle([
      record({ note: "cached at /Users/alice/Downloads/prog.exe" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    const pathFinding = result.findings.find(
      (finding) => finding.rule_id === "local-path-posix-home",
    );
    // A digest over a guessable path would confirm candidate guesses
    // offline; low-entropy findings report length only.
    expect(pathFinding).toBeDefined();
    expect(pathFinding).not.toHaveProperty("matched_hash_prefix");
    // High-entropy credential findings keep the verification prefix.
    const tokenBundle = createEvidenceBundle([
      record({ header: "Bearer abc123def456ghi789" }),
    ]);
    const tokenFinding = auditEvidenceBundle(tokenBundle).findings.find(
      (finding) => finding.rule_id === "credential-bearer-token",
    );
    expect(tokenFinding?.matched_hash_prefix).toMatch(/^[0-9a-f]{8}$/);
  });

  it("does not treat http URL path segments as home directories", () => {
    const bundle = createEvidenceBundle([
      record({ url: "https://example.test/Users/alice/page" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.warnings).toBe(0);
    expect(result.findings).toEqual([]);
  });

  it("flags local home paths mixed with HTTP URLs", () => {
    const bundle = createEvidenceBundle([
      record({
        note: "Downloaded https://example.test/file to /Users/alice/private/file",
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.findings).toEqual([
      expect.objectContaining({
        rule_id: "local-path-posix-home",
        pointer: "/normalized_result/note",
      }),
    ]);
  });

  it("flags POSIX and Windows home paths separately in one string", () => {
    const bundle = createEvidenceBundle([
      record({
        note: "cached C:\\Users\\carol\\out.bin and /Users/alice/out.bin",
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.findings.map((finding) => finding.rule_id).sort()).toEqual([
      "local-path-posix-home",
      "local-path-windows-home",
    ]);
  });

  it("does not duplicate Windows path findings across formats", () => {
    const bundle = createEvidenceBundle([
      record({ note: "dumped to C:\\Users\\alice\\Desktop\\out.bin" }),
    ]);
    const result = auditEvidenceBundle(bundle);
    const pathFindings = result.findings.filter((finding) =>
      finding.rule_id.startsWith("local-path-"),
    );
    expect(pathFindings.length).toBe(1);
    expect(pathFindings[0]!.rule_id).toBe("local-path-windows-home");
  });

  it("flags Stripe, Slack, and PEM private key material", () => {
    const bundle = createEvidenceBundle([
      record({
        stripe: "sk_live_" + "a".repeat(24),
        slack: "xoxb-" + "1234567890".repeat(2),
        pem: "-----BEGIN RSA PRIVATE KEY-----",
      }),
    ]);
    const result = auditEvidenceBundle(bundle);
    expect(result.findings.map((finding) => finding.rule_id).sort()).toEqual([
      "credential-private-key",
      "credential-slack-token",
      "credential-stripe-live-key",
    ]);
  });
});
