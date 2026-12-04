import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createCapaMatchesService } from "../../../src/composition/capa.js";
import { capaMatchesSchema } from "../../../src/domain/capa/capaMatches.js";
import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";

/** The installed command, or undefined; this lane skips without it. */
const find = (): string | undefined => {
  if (process.platform === "win32") return undefined;
  try {
    const path = execFileSync("which", ["capa"], { encoding: "utf8" }).trim();
    return path === "" ? undefined : path;
  } catch {
    return undefined;
  }
};

const command = find();
const realCapaTest = it.skipIf(command === undefined);

/**
 * 64-bit shellcode: `aesdec xmm0, xmm1; ret`. capa treats offset 0 as a
 * function, so the rule below matches it at capa's shellcode base address.
 */
const AES_SHELLCODE = Buffer.from([0x66, 0x0f, 0x38, 0xde, 0xc1, 0xc3]);

/**
 * The capa-rules rule `decrypt data using AES via x86 extensions`, reduced to
 * the instruction this shellcode uses. Writing it here keeps the lane
 * independent of whether the installed capa ships rules.
 */
const AES_RULE = `rule:
  meta:
    name: decrypt data using AES via x86 extensions
    namespace: data-manipulation/encryption/aes
    authors:
      - moritz.raabe@mandiant.com
    scopes:
      static: function
      dynamic: unsupported
    att&ck:
      - Defense Evasion::Deobfuscate/Decode Files or Information [T1140]
    mbc:
      - Cryptography::Decrypt Data::AES [C0031.001]
  features:
    - or:
      - mnemonic: aesdec
`;

/** The running test's remaining deadline, so a hung capa reports itself. */
const commandDeadline = (): number => {
  const deadline = runningTestDeadline();
  if (deadline === undefined) throw new Error("Expected a test deadline");
  return deadline;
};

const service = () =>
  createCapaMatchesService({ ...process.env, REA_CAPA_COMMAND: command });

// Runs only where capa is installed. The stand-in tests cover argv, parsing
// and failure classification; this lane checks real capa's result document
// and exit codes against them.
realCapaTest(
  "reports the matched rule with its ATT&CK id and address from the installed capa",
  { tags: ["long-running"] },
  async () => {
    const root = await createTestTempDirectory("rea-capa-real-");
    const sample = join(root, "aes.sc64");
    const rules = join(root, "aes-x86-extensions.yml");
    await writeFile(sample, AES_SHELLCODE);
    await writeFile(rules, AES_RULE);
    const capa = service();
    try {
      const result = await capa.inspect({
        path: sample,
        rules_path: rules,
        format: "sc64",
        command_timeout_ms: commandDeadline(),
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const report = capaMatchesSchema.parse(result.value.normalized_result);
      expect(report.artifact).toEqual({
        path: sample,
        sha256: createHash("sha256").update(AES_SHELLCODE).digest("hex"),
        bytes: AES_SHELLCODE.length,
      });
      // capa read the staged copy of the rule, bound by its manifest digest.
      expect(report.rule_set).toEqual({
        sha256: createHash("sha256")
          .update(
            `${createHash("sha256").update(AES_RULE).digest("hex")}  aes-x86-extensions.yml\n`,
          )
          .digest("hex"),
        files: 1,
        bytes: Buffer.byteLength(AES_RULE),
      });
      expect(report.capa.version).toMatch(/^\d+\.\d+/u);
      expect(report.rules).toHaveLength(1);
      const [rule] = report.rules;
      expect(rule).toMatchObject({
        name: "decrypt data using AES via x86 extensions",
        namespace: "data-manipulation/encryption/aes",
        attack: [{ id: "T1140" }],
        mbc: [{ id: "C0031.001" }],
        match_count: 1,
      });
      expect(rule?.match_addresses).toEqual([
        { type: "absolute", value: expect.any(Number) },
      ]);
      expect(report.coverage.status).toBe("complete");
    } finally {
      await capa.close();
    }
  },
);

realCapaTest(
  "types the installed capa's unsupported-file exit as invalid input on path",
  { tags: ["long-running"] },
  async () => {
    const root = await createTestTempDirectory("rea-capa-real-");
    const sample = join(root, "not-a-pe.txt");
    const rules = join(root, "aes-x86-extensions.yml");
    await writeFile(sample, "plain text, not an executable\n".repeat(16));
    await writeFile(rules, AES_RULE);
    const capa = service();
    try {
      const result = await capa.inspect({
        path: sample,
        rules_path: rules,
        command_timeout_ms: commandDeadline(),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag, JSON.stringify(result.error)).toBe(
        "AnalysisInputError",
      );
      if (!(result.error instanceof AnalysisInputError)) return;
      expect(result.error.userMessage).toContain("unsupported file type");
      expect(result.error.issues.map(({ path }) => path)).toEqual([["path"]]);
    } finally {
      await capa.close();
    }
  },
);

realCapaTest(
  "types a rule the installed capa cannot load as invalid input on rules_path",
  { tags: ["long-running"] },
  async () => {
    const root = await createTestTempDirectory("rea-capa-real-");
    const sample = join(root, "aes.sc64");
    const rules = join(root, "broken.yml");
    await writeFile(rules, "rule:\n  meta:\n    name: missing features\n");
    await writeFile(sample, AES_SHELLCODE);
    const capa = service();
    try {
      const result = await capa.inspect({
        path: sample,
        rules_path: rules,
        format: "sc64",
        command_timeout_ms: commandDeadline(),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag, JSON.stringify(result.error)).toBe(
        "AnalysisInputError",
      );
      if (!(result.error instanceof AnalysisInputError)) return;
      expect(result.error.userMessage).toContain("invalid rule");
      expect(result.error.issues.map(({ path }) => path)).toEqual([
        ["rules_path"],
      ]);
    } finally {
      await capa.close();
    }
  },
);
