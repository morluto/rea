import { createHash } from "node:crypto";
import { Dir, type Dirent } from "node:fs";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { CapaMatchesService } from "../../../src/application/capa/CapaMatchesService.js";
import { createCapaMatchesService } from "../../../src/composition/capa.js";
import {
  CapaMatchesProvider,
  type CapaLauncher,
} from "../../../src/capa/CapaMatchesProvider.js";
import {
  CAPA_RULE_BYTES,
  CAPA_RULE_FILES,
  capaMatchesSchema,
  capaRuleWalkEntries,
} from "../../../src/domain/capa/capaMatches.js";
import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import { primaryAnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ok } from "../../../src/domain/result.js";
import { OwnedDirectoryHandle } from "../../../src/filesystem/OwnedDirectoryHandle.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  CAPA_STUB_SAMPLE as SAMPLE,
  capaStubService as stubService,
  writeCapaStub,
} from "../../fixtures/capa/capaStub.js";
import { expectProviderLaunchCleanup } from "../../support/process/expectProviderLaunchCleanup.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { testWaitDeadline } from "../../support/testWait.js";

const it = test.skipIf(process.platform === "win32");

/**
 * The stand-in's PID within the test deadline. When `running` is given, an
 * inspection that settles before the stand-in publishes its PID fails the
 * wait with that result instead of waiting out the deadline.
 */
const stubPid = (args: string, running?: Promise<unknown>): Promise<number> => {
  const published = waitForTestPidFile(`${args}.pid`, testWaitDeadline());
  if (running === undefined) return published;
  const settledFirst = running.then((result) => {
    throw new Error(
      `capa inspection settled before the stand-in started: ${JSON.stringify(result)}`,
    );
  });
  settledFirst.catch(() => undefined);
  return Promise.race([published, settledFirst]);
};

/** A minimal capa rule body; the stand-in never parses it. */
const RULE = "rule:\n  meta:\n    name: encrypt data using RC4 PRGA\n";

/** The rule_set digest: `<sha256>  <relative path>` lines sorted by path. */
const manifestDigest = (files: readonly (readonly [string, string])[]) =>
  createHash("sha256")
    .update(
      [...files]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(
          ([path, text]) =>
            `${createHash("sha256").update(text).digest("hex")}  ${path}\n`,
        )
        .join(""),
    )
    .digest("hex");

const fixture = async (mode: string) => {
  const root = await createTestTempDirectory("rea-capa-provider-");
  const command = await writeCapaStub(root);
  const sample = join(root, "sample.exe");
  await writeFile(sample, SAMPLE);
  const args = join(root, "args.json");
  const service = stubService(command, {
    ...process.env,
    CAPA_STUB_MODE: mode,
    CAPA_STUB_ARGS: args,
  });
  return { root, command, sample, args, service };
};

describe("inspect_capa_matches with a capa stand-in", () => {
  it("binds matched capabilities to the file digest and passes argv without a shell", async () => {
    const { sample, args, service } = await fixture("match");
    const result = await service.inspect({ path: sample });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = capaMatchesSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
      cwd: string;
    };
    expect(recorded.args.slice(0, 2)).toEqual(["-j", "-q"]);
    expect(recorded.args).toHaveLength(3);
    const snapshotTarget = recorded.args[2]!;
    expect(snapshotTarget).not.toBe(sample);
    expect(recorded.cwd).toBe(parse(snapshotTarget).root);
    await expect(stat(dirname(snapshotTarget))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(report.artifact).toEqual({
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    });
    expect(report.rules_path).toBeNull();
    expect(report.rule_set).toBeNull();
    expect(report.capa).toEqual({
      version: "7.4.0",
      flavor: "static",
      format: "pe",
      arch: "amd64",
      os: "windows",
      base_address: { type: "absolute", value: 0x140000000 },
    });
    expect(report.rules).toEqual([
      {
        name: "encrypt data using RC4 PRGA",
        namespace: "data-manipulation/encryption/rc4",
        scopes: { static: "function", dynamic: "unsupported" },
        attack: [
          {
            id: "T1027",
            tactic: "Defense Evasion",
            technique: "Obfuscated Files or Information",
            subtechnique: null,
          },
        ],
        mbc: [
          {
            id: "C0027.009",
            objective: "Cryptography",
            behavior: "Encrypt Data",
            method: "RC4",
          },
        ],
        match_count: 3,
        match_addresses: [
          { type: "absolute", value: 0x140001000 },
          { type: "absolute", value: 0x140002000 },
          { type: "absolute", value: 0x140003000 },
        ],
      },
    ]);
    expect(report.coverage).toEqual({
      status: "complete",
      matched_rules: 1,
      library_rules: 1,
      match_addresses: 3,
      listed_match_addresses: 3,
      file_limitation_rules: [],
    });
    expect(report.limits).toEqual({
      max_matches_per_rule: { value: 16, source: "default" },
      max_output_bytes: { value: 64 * 1024 * 1024, source: "default" },
      command_timeout_ms: { value: 600_000, source: "default" },
      max_file_bytes: 512 * 1024 * 1024,
      max_rule_files: 20_000,
      max_rule_bytes: 64 * 1024 * 1024,
    });
    expect(result.value.subject).toMatchObject({
      local_path: sample,
      identity: { sha256: report.artifact.sha256 },
    });
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("passes staged rules and format and reports unlisted addresses as partial", async () => {
    const { root, sample, args, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(rules);
    await writeFile(join(rules, "rc4.yml"), RULE);
    const result = await service.inspect({
      path: sample,
      rules_path: rules,
      format: "pe",
      max_matches_per_rule: 1,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = capaMatchesSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
      rules: Record<string, string>;
    };
    expect(recorded.args).toHaveLength(7);
    expect(recorded.args.slice(0, 3)).toEqual(["-j", "-q", "-r"]);
    expect(recorded.args.slice(4, 6)).toEqual(["-f", "pe"]);
    expect(recorded.args[3]).not.toBe(rules);
    expect(dirname(recorded.args[3]!)).toBe(dirname(recorded.args[6]!));
    expect(recorded.rules).toEqual({ "rc4.yml": RULE });
    expect(report.rules_path).toBe(rules);
    expect(report.rule_set).toEqual({
      sha256: manifestDigest([["rc4.yml", RULE]]),
      files: 1,
      bytes: Buffer.byteLength(RULE),
    });
    expect(report.format).toBe("pe");
    expect(report.rules[0]?.match_addresses).toHaveLength(1);
    expect(report.coverage).toMatchObject({
      status: "partial",
      match_addresses: 3,
      listed_match_addresses: 1,
    });
    expect(report.limits.max_matches_per_rule).toEqual({
      value: 1,
      source: "request",
    });
    expect(report.limitations).toContain(
      "2 of 3 match addresses are counted but not listed because max_matches_per_rule is 1.",
    );
  });

  it.each([
    { mode: "unsupported", reason: "unsupported file type" },
    { mode: "corrupt", reason: "corrupt file" },
    { mode: "arch", reason: "unsupported architecture" },
    { mode: "os", reason: "unsupported operating system" },
  ])(
    "reports a file capa refuses ($mode) as invalid input on path",
    async ({ mode, reason }) => {
      const { sample, service } = await fixture(mode);
      const result = await service.inspect({ path: sample });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisInputError");
      if (!(result.error instanceof AnalysisInputError)) return;
      expect(result.error.userMessage).toContain(reason);
      expect(result.error.issues.map(({ path }) => path)).toEqual([["path"]]);
    },
  );

  it("replaces the private snapshot path with the caller's path in capa's reason", async () => {
    const { sample, service } = await fixture("unsupported");
    const result = await service.inspect({ path: sample });
    expect(!result.ok && result.error.userMessage).toContain(sample);
  });

  it("reports capa's file-limitation rule on a packed file as a limitation with partial coverage", async () => {
    const { sample, service } = await fixture("packed");
    const result = await service.inspect({ path: sample });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = capaMatchesSchema.parse(result.value.normalized_result);
    expect(report.rules.map(({ name }) => name)).toEqual([
      "encrypt data using RC4 PRGA",
    ]);
    expect(report.coverage).toEqual({
      status: "partial",
      matched_rules: 1,
      library_rules: 1,
      match_addresses: 3,
      listed_match_addresses: 3,
      file_limitation_rules: ["(internal) packer file limitation"],
    });
    expect(report.limitations).toContain(
      'capa matched its file-limitation rule "(internal) packer file limitation" (This sample appears to be packed.): capa\'s static analysis may see only the packer, installer or script wrapper, so these matches may be misleading or incomplete. Unpack or extract the program and analyze that file.',
    );
  });

  it.each([
    { rules: true, tag: "AnalysisInputError" },
    { rules: false, tag: "AnalysisCapabilityUnavailableError" },
  ])(
    "reports unloadable rules (rules_path given: $rules) as $tag",
    async ({ rules, tag }) => {
      const { root, sample, service } = await fixture("rules");
      const rulesPath = join(root, "rules");
      await mkdir(rulesPath);
      await writeFile(join(rulesPath, "bad.yml"), "rule:\n");
      const result = await service.inspect({
        path: sample,
        ...(rules ? { rules_path: rulesPath } : {}),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe(tag);
      expect(result.error.userMessage).toContain("invalid rule");
      if (rules)
        expect(result.error.userMessage).toContain(join(rulesPath, "bad.yml"));
    },
  );

  it("stages exactly the rule files capa loads from a rules directory, linked files included, and binds them", async () => {
    const { root, sample, args, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(join(rules, "nested", "deeper"), { recursive: true });
    await mkdir(join(rules, ".github", "workflows"), { recursive: true });
    await writeFile(join(rules, "rc4.yml"), RULE);
    await writeFile(
      join(rules, "nested", "deeper", "aes.yml"),
      `${RULE}# aes\n`,
    );
    await writeFile(join(rules, "README.md"), "not a rule\n");
    await writeFile(join(rules, "nested", "notes.yaml"), "not loaded\n");
    await writeFile(
      join(rules, ".github", "workflows", "ci.yml"),
      "on: push\n",
    );
    await symlink(join(rules, "nested"), join(rules, "linked.yml"));
    const shared = join(root, "shared-rule.txt");
    await writeFile(shared, `${RULE}# shared\n`);
    await symlink(shared, join(rules, "nested", "shared.yml"));
    const result = await service.inspect({ path: sample, rules_path: rules });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = capaMatchesSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
      rules: Record<string, string>;
    };
    const staged: [string, string][] = [
      ["nested/deeper/aes.yml", `${RULE}# aes\n`],
      ["nested/shared.yml", `${RULE}# shared\n`],
      ["rc4.yml", RULE],
    ];
    expect(recorded.rules).toEqual(Object.fromEntries(staged));
    expect(report.rule_set).toEqual({
      sha256: manifestDigest(staged),
      files: staged.length,
      bytes: staged.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0),
    });
    await expect(stat(recorded.args[3]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("walks the rules directory the caller selected through a linked directory and ..", async () => {
    const { root, sample, args, service } = await fixture("match");
    // work/link/../rules resolves through the link to other/rules; a lexical
    // join would collapse it to work/rules, a different directory.
    await mkdir(join(root, "other", "child"), { recursive: true });
    await mkdir(join(root, "other", "rules"));
    await writeFile(join(root, "other", "rules", "selected.yml"), RULE);
    await mkdir(join(root, "work", "rules"), { recursive: true });
    await writeFile(
      join(root, "work", "rules", "sibling.yml"),
      `${RULE}# sibling\n`,
    );
    await symlink(join(root, "other", "child"), join(root, "work", "link"));
    const rules = `${join(root, "work", "link")}/../rules`;
    const result = await service.inspect({ path: sample, rules_path: rules });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = capaMatchesSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      rules: Record<string, string>;
    };
    expect(recorded.rules).toEqual({ "selected.yml": RULE });
    expect(report.rules_path).toBe(rules);
    expect(report.rule_set).toEqual({
      sha256: manifestDigest([["selected.yml", RULE]]),
      files: 1,
      bytes: Buffer.byteLength(RULE),
    });
  });

  it("refuses a rules directory above max_rule_files and admits it when raised", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(join(rules, "nested"), { recursive: true });
    await writeFile(join(rules, "one.yml"), RULE);
    await writeFile(join(rules, "two.yml"), RULE);
    await writeFile(join(rules, "nested", "three.yml"), RULE);
    const refused = await service.inspect({
      path: sample,
      rules_path: rules,
      max_rule_files: 2,
    });
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    if (refused.ok) return;
    expect(refused.error._tag).toBe("AnalysisInputError");
    if (!(refused.error instanceof AnalysisInputError)) return;
    expect(refused.error.userMessage).toContain("more than 2 rule files");
    expect(refused.error.issues.map(({ path }) => path)).toEqual([
      ["rules_path"],
    ]);
    expect(refused.error.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_rule_files",
      effective_value: 2,
      unit: "count",
      minimum: CAPA_RULE_FILES.minimum,
      maximum: CAPA_RULE_FILES.maximum,
      default_value: CAPA_RULE_FILES.default_value,
      applies_at: "next_call",
    });
    const projected = projectAnalysisError(refused.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      details: { limit: refused.error.limit },
    });
    expect(projected.remediation?.action).toContain("Raise max_rule_files");
    expect(projected.remediation?.action).toContain(
      `up to ${String(CAPA_RULE_FILES.maximum)}`,
    );

    const admitted = await service.inspect({
      path: sample,
      rules_path: rules,
      max_rule_files: 3,
    });
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    if (!admitted.ok) return;
    const report = capaMatchesSchema.parse(admitted.value.normalized_result);
    expect(report.rule_set).toMatchObject({ files: 3 });
    expect(report.limits.max_rule_files).toBe(3);
  });

  it("bounds staged rules by one shared max_rule_bytes allowance, not max_file_bytes", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(join(rules, "one.yml"), RULE);
    await writeFile(join(rules, "two.yml"), RULE);
    const ruleBytes = Buffer.byteLength(RULE);
    const refused = await service.inspect({
      path: sample,
      rules_path: rules,
      // Each rule fits alone; the two together do not.
      max_rule_bytes: ruleBytes * 2 - 1,
    });
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    if (refused.ok) return;
    const projected = projectAnalysisError(refused.error);
    expect(projected.details).toMatchObject({
      limit: {
        control_kind: "parameter",
        parameter: "max_rule_bytes",
        effective_value: ruleBytes * 2 - 1,
        unit: "bytes",
        minimum: CAPA_RULE_BYTES.minimum,
        maximum: CAPA_RULE_BYTES.maximum,
        default_value: CAPA_RULE_BYTES.default_value,
        applies_at: "next_call",
        required_value: ruleBytes * 2,
      },
    });

    const admitted = await service.inspect({
      path: sample,
      rules_path: rules,
      max_rule_bytes: ruleBytes * 2,
      // The analyzed-file allowance no longer applies to rule files.
      max_file_bytes: Math.max(1, ruleBytes - 1),
    });
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    if (!admitted.ok) return;
    const report = capaMatchesSchema.parse(admitted.value.normalized_result);
    expect(report.rule_set).toMatchObject({ files: 2, bytes: ruleBytes * 2 });
    expect(report.limits.max_rule_bytes).toBe(ruleBytes * 2);
  });

  it("keeps the identities of rule files staged before a later rule fails", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(rules, { recursive: true });
    const texts: Record<string, string> = {
      "one.yml": `${RULE}# one\n`,
      "two.yml": `${RULE}# two\n`,
    };
    for (const [name, text] of Object.entries(texts))
      await writeFile(join(rules, name), text);
    const ruleBytes = Buffer.byteLength(texts["one.yml"]!);
    const refused = await service.inspect({
      path: sample,
      rules_path: rules,
      // Each rule fits alone; whichever is staged second is refused.
      max_rule_bytes: ruleBytes * 2 - 1,
    });
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    if (refused.ok) return;
    const kept = refused.error.argumentObservations;
    expect(kept).toHaveLength(1);
    const name = kept[0]!.argument.slice("rules_path/".length);
    expect(Object.keys(texts)).toContain(name);
    expect(kept).toEqual([
      {
        argument: `rules_path/${name}`,
        observation: {
          kind: "file-snapshot-hash",
          path: join(rules, name),
          sha256: createHash("sha256").update(texts[name]!).digest("hex"),
          bytes: ruleBytes,
        },
      },
    ]);
    expect(projectAnalysisError(refused.error).details).toMatchObject({
      argument_observations: kept,
    });
  });

  it("keeps every staged rule identity and the rule set when the analyzed file then fails", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(join(rules, "nested"), { recursive: true });
    await writeFile(join(rules, "one.yml"), RULE);
    await writeFile(join(rules, "nested", "two.yml"), RULE);
    const ruleBytes = Buffer.byteLength(RULE);
    const ruleSha = createHash("sha256").update(RULE).digest("hex");
    const refused = await service.inspect({
      path: sample,
      rules_path: rules,
      max_file_bytes: SAMPLE.length - 1,
    });
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    if (refused.ok) return;
    // The analyzed file is the primary failure, not a rule file.
    expect(projectAnalysisError(refused.error).details).toMatchObject({
      limit: { parameter: "max_file_bytes" },
    });
    const kept = [...refused.error.argumentObservations].sort((left, right) =>
      left.argument < right.argument ? -1 : 1,
    );
    expect(kept).toEqual([
      {
        argument: "rules_path",
        observation: {
          kind: "capa-rule-set",
          path: rules,
          sha256: manifestDigest([
            ["nested/two.yml", RULE],
            ["one.yml", RULE],
          ]),
          files: 2,
          bytes: ruleBytes * 2,
        },
      },
      {
        argument: "rules_path/nested/two.yml",
        observation: {
          kind: "file-snapshot-hash",
          path: join(rules, "nested", "two.yml"),
          sha256: ruleSha,
          bytes: ruleBytes,
        },
      },
      {
        argument: "rules_path/one.yml",
        observation: {
          kind: "file-snapshot-hash",
          path: join(rules, "one.yml"),
          sha256: ruleSha,
          bytes: ruleBytes,
        },
      },
    ]);
  });

  it("bounds the rules walk by entries examined, not only by rule files found", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(join(rules, "notes"), { recursive: true });
    await writeFile(join(rules, "one.yml"), RULE);
    // One rule among more non-rule entries than max_rule_files 1 admits.
    const allowed = capaRuleWalkEntries(1);
    await Promise.all(
      Array.from({ length: allowed }, (_, index) =>
        writeFile(join(rules, "notes", `note-${String(index)}.txt`), ""),
      ),
    );
    const refused = await service.inspect({
      path: sample,
      rules_path: rules,
      max_rule_files: 1,
    });
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    if (refused.ok) return;
    expect(refused.error._tag).toBe("AnalysisInputError");
    if (!(refused.error instanceof AnalysisInputError)) return;
    expect(refused.error.userMessage).toContain(
      `more than ${String(allowed)} files and directories`,
    );
    expect(refused.error.issues.map(({ path }) => path)).toEqual([
      ["rules_path"],
    ]);
    expect(refused.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_rule_files",
      effective_value: 1,
    });

    // The same tree is admitted once max_rule_files admits the walk.
    const admitted = await service.inspect({
      path: sample,
      rules_path: rules,
      max_rule_files: allowed,
    });
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    if (!admitted.ok) return;
    const report = capaMatchesSchema.parse(admitted.value.normalized_result);
    expect(report.rule_set).toMatchObject({ files: 1 });
  });

  it.each([
    { name: "a completed walk", maxRuleFiles: undefined },
    { name: "a walk refused by max_rule_files", maxRuleFiles: 1 },
  ])(
    "keeps a rules directory handle whose close fails after $name and retries it on close",
    async ({ maxRuleFiles }) => {
      const { root, sample, service } = await fixture("match");
      const rules = join(root, "rules");
      await mkdir(rules, { recursive: true });
      await writeFile(join(rules, "one.yml"), RULE);
      await writeFile(join(rules, "two.yml"), RULE);
      let closeAttempts = 0;
      const nativeClose = OwnedDirectoryHandle.prototype.close;
      const closeSpy = vi
        .spyOn(OwnedDirectoryHandle.prototype, "close")
        .mockImplementation(function (this: OwnedDirectoryHandle) {
          closeAttempts += 1;
          if (closeAttempts === 1)
            return Promise.reject(
              new Error("injected rules directory close failure"),
            );
          return nativeClose.call(this);
        });
      try {
        const result = await service.inspect({
          path: sample,
          rules_path: rules,
          ...(maxRuleFiles === undefined
            ? {}
            : { max_rule_files: maxRuleFiles }),
        });
        expect(result.ok, JSON.stringify(result)).toBe(false);
        if (result.ok) return;
        expect(result.error.cleanupIncomplete).toBe(true);
        expect(result.error.cleanupResources).toContain(rules);
        if (maxRuleFiles !== undefined) {
          // The walk refusal stays the primary failure beside the cleanup.
          const primary = primaryAnalysisError(result.error);
          expect(primary._tag).toBe("AnalysisInputError");
          expect(projectAnalysisError(result.error).details).toMatchObject({
            limit: { parameter: "max_rule_files", effective_value: 1 },
          });
        }
        await expect(service.close()).resolves.toBeUndefined();
        expect(closeAttempts).toBe(2);
        expect(result.error.cleanupIncomplete).toBe(false);
      } finally {
        closeSpy.mockRestore();
        await service.close();
      }
    },
  );

  it("keeps a cancellation primary beside a rules directory handle whose close fails", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(join(rules, "one.yml"), RULE);
    await writeFile(join(rules, "two.yml"), RULE);
    const controller = new AbortController();
    const nativeRead = Dir.prototype.read;
    const readSpy = vi
      .spyOn(Dir.prototype, "read")
      .mockImplementation(function (this: Dir) {
        // Cancel while the walk holds the directory open.
        controller.abort("cancelled during the rules walk");
        return (nativeRead as (this: Dir) => Promise<Dirent | null>).call(this);
      } as typeof Dir.prototype.read);
    let closeAttempts = 0;
    const nativeClose = OwnedDirectoryHandle.prototype.close;
    const closeSpy = vi
      .spyOn(OwnedDirectoryHandle.prototype, "close")
      .mockImplementation(function (this: OwnedDirectoryHandle) {
        closeAttempts += 1;
        if (closeAttempts === 1)
          return Promise.reject(
            new Error("injected rules directory close failure"),
          );
        return nativeClose.call(this);
      });
    try {
      const result = await service.inspect(
        { path: sample, rules_path: rules },
        { signal: controller.signal },
      );
      expect(result.ok, JSON.stringify(result)).toBe(false);
      if (result.ok) return;
      // The cancellation stays primary beside the retained handle close.
      expect(primaryAnalysisError(result.error)._tag).toBe(
        "AnalysisCancelledError",
      );
      expect(projectAnalysisError(result.error).category).toBe("cancelled");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain(rules);
      readSpy.mockRestore();
      await expect(service.close()).resolves.toBeUndefined();
      expect(closeAttempts).toBe(2);
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      readSpy.mockRestore();
      closeSpy.mockRestore();
      await service.close();
    }
  });

  it("omits max_rule_bytes required_value when rule files remain unmeasured", async () => {
    const { root, sample, service } = await fixture("match");
    const rules = join(root, "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(join(rules, "one.yml"), RULE);
    await writeFile(join(rules, "two.yml"), RULE);
    await writeFile(join(rules, "three.yml"), RULE);
    const ruleBytes = Buffer.byteLength(RULE);
    const refused = await service.inspect({
      path: sample,
      rules_path: rules,
      // The second rule file is refused while a third is still unread, so
      // the bytes staged so far only bound the total from below.
      max_rule_bytes: ruleBytes * 2 - 1,
    });
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    if (refused.ok) return;
    const projected = projectAnalysisError(refused.error);
    expect(projected.details).toMatchObject({
      limit: {
        parameter: "max_rule_bytes",
        effective_value: ruleBytes * 2 - 1,
      },
    });
    expect(projected.details?.limit).not.toHaveProperty("required_value");
  });

  it("binds a single rule file by its name and contents", async () => {
    const { root, sample, args, service } = await fixture("match");
    const rules = join(root, "only-rule.yml");
    await writeFile(rules, RULE);
    const result = await service.inspect({ path: sample, rules_path: rules });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = capaMatchesSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
      rules: Record<string, string>;
    };
    expect(recorded.args[3]).not.toBe(rules);
    expect(parse(recorded.args[3]!).base).toBe("only-rule.yml");
    expect(report.rule_set).toEqual({
      sha256: manifestDigest([["only-rule.yml", RULE]]),
      files: 1,
      bytes: Buffer.byteLength(RULE),
    });
    expect(report.limitations).toContain(
      "The analyzed file and the rule files capa loads from rules_path are copied into an owned snapshot while computing their SHA-256 digests, and capa reads only that snapshot; rule_set.sha256 binds the staged rules.",
    );
  });

  it("refuses a missing rules_path on rules_path before capa starts", async () => {
    const { root, sample, args, service } = await fixture("match");
    const result = await service.inspect({
      path: sample,
      rules_path: join(root, "missing-rules"),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisInputError");
    if (!(result.error instanceof AnalysisInputError)) return;
    expect(result.error.issues.map(({ path }) => path)).toEqual([
      ["rules_path"],
    ]);
    await expect(stat(args)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses stdout that is not a capa result document", async () => {
    const { sample, service } = await fixture("garbage");
    const result = await service.inspect({ path: sample });
    expect(!result.ok && result.error._tag).toBe("AnalysisOutputError");
  });

  it("refuses a snapshot that changed during the run", async () => {
    const { sample, service } = await fixture("mutate");
    const result = await service.inspect({ path: sample });
    expect(!result.ok && result.error._tag).toBe(
      "AnalysisArtifactChangedError",
    );
  });

  it("cancels a running analysis and leaves nothing to clean up", async () => {
    const { sample, args, service } = await fixture("hang");
    const controller = new AbortController();
    const pending = service.inspect(
      { path: sample },
      { signal: controller.signal },
    );
    try {
      const pid = await stubPid(args, pending);
      controller.abort();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cleanupIncomplete).toBe(false);
      await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    } finally {
      // Stop and join the run even when the wait or an assertion failed.
      controller.abort();
      await pending;
      await service.close();
    }
  });

  it("retains a failed process cleanup and retries it before the next run", async () => {
    const { command, sample, args } = await fixture("hang");
    let attempts = 0;
    const launcher: CapaLauncher = async (spawn) => {
      const launched = await spawnOwnedProviderProcess(spawn);
      const cleanup =
        launched.cleanup ??
        (() => cleanupOwnedProcessGroup(launched.ownership));
      return {
        ...launched,
        cleanup: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("injected cleanup failure");
          return cleanup();
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, CAPA_STUB_MODE: "hang", CAPA_STUB_ARGS: args },
      launcher,
    );
    try {
      const first = await service.inspect({
        path: sample,
        command_timeout_ms: 300,
      });
      expect(first.ok).toBe(false);
      if (first.ok) return;
      expect(first.error.cleanupIncomplete).toBe(true);
      const pid = await stubPid(args);
      const second = await service.inspect({
        path: sample,
        command_timeout_ms: 300,
      });
      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.error._tag).toBe("AnalysisTimeoutError");
      expect(second.error.cleanupIncomplete).toBe(false);
      await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    } finally {
      // Closing retries any cleanup the run retained.
      await service.close();
    }
  });

  const cancelDuringSnapshotRemoval = (
    command: string,
    mode: string,
    failFirstRemoval: boolean,
  ) => {
    const controller = new AbortController();
    let removals = 0;
    const environment = { ...process.env, CAPA_STUB_MODE: mode };
    const service = new CapaMatchesService(
      new CapaMatchesProvider({
        environment,
        selectCommand: () => ok(command),
        createRuntime: async () => {
          const real = await PrivateRuntimeRoot.create({ prefix: "rea-capa-" });
          return {
            path: real.path,
            close: async () => {
              removals += 1;
              if (removals === 1) {
                controller.abort("cancelled during snapshot removal");
                if (failFirstRemoval)
                  throw new Error("injected snapshot removal failure");
              }
              return real.close();
            },
          };
        },
      }),
      environment,
    );
    return { controller, service, removals: () => removals };
  };

  it("retains completed Evidence when cancelled during final snapshot removal", async () => {
    const { command, sample } = await fixture("match");
    const { controller, service } = cancelDuringSnapshotRemoval(
      command,
      "match",
      false,
    );
    const result = await service.inspect(
      { path: sample },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    const partialEvidence = result.error.partialObservation as {
      normalized_result?: unknown;
      operation?: string;
    };
    expect(partialEvidence?.operation).toBe("inspect_capa_matches");
    const retained = capaMatchesSchema.parse(
      partialEvidence?.normalized_result,
    );
    expect(retained.rules.map(({ name }) => name)).toEqual([
      "encrypt data using RC4 PRGA",
    ]);
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("keeps a capa refusal primary with the cancellation and retained removal when final snapshot removal fails while cancelled", async () => {
    const { command, sample } = await fixture("unsupported");
    const { controller, service, removals } = cancelDuringSnapshotRemoval(
      command,
      "unsupported",
      true,
    );
    const result = await service.inspect(
      { path: sample },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cleanupIncomplete).toBe(true);
    const primary = primaryAnalysisError(result.error);
    expect(primary._tag).toBe("AnalysisInputError");
    expect(primary.secondaryFailures).toEqual([
      expect.objectContaining({ _tag: "AnalysisCancelledError" }),
    ]);
    await expect(service.close()).resolves.toBeUndefined();
    expect(removals()).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
  });

  it.each([
    {
      name: "a missing configured path",
      environment: (root: string) => ({
        ...process.env,
        REA_CAPA_COMMAND: join(root, "missing-capa"),
      }),
      reason: "was not found or is not an executable file",
    },
    {
      name: "a bare name missing from PATH",
      environment: (root: string) => ({ PATH: root }),
      reason: "The capa command capa was not found on PATH.",
    },
  ])(
    "refuses $name before copying the selected file",
    async ({ environment, reason }) => {
      const { root, sample } = await fixture("match");
      const createRuntime = vi.spyOn(PrivateRuntimeRoot, "create");
      try {
        const service = createCapaMatchesService(environment(root));
        const result = await service.inspect({ path: sample });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(createRuntime).not.toHaveBeenCalled();
        expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(result.error.message).toContain(reason);
        expect(result.error.userMessage).toContain("REA_CAPA_COMMAND");
      } finally {
        createRuntime.mockRestore();
      }
    },
  );
});
