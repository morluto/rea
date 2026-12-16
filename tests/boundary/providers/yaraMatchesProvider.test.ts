import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, parse, relative, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { createYaraMatchesService } from "../../../src/composition/yara.js";
import { YaraMatchesService } from "../../../src/application/yara/YaraMatchesService.js";
import {
  primaryAnalysisError,
  resolvedAnalysisError,
} from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ok } from "../../../src/domain/result.js";
import {
  YARA_SETTING_BOUNDS,
  yaraMatchesSchema,
} from "../../../src/domain/yara/yaraMatches.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import {
  YaraMatchesProvider,
  type YaraLauncher,
} from "../../../src/yara/YaraMatchesProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  interpreterLauncher,
  writeYaraStub,
  writeYaraXStub,
  YARA_STUB_RULE as RULE,
  YARA_STUB_SAMPLE as SAMPLE,
  yaraStubService as stubService,
} from "../../fixtures/yara/yaraStub.js";
import {
  YARA_X_RECORDED_RULES,
  YARA_X_RECORDINGS,
  type YaraXRecording,
} from "../../fixtures/yara/yaraXRecordings.js";
import { yaraImplementationOf } from "../../../src/yara/YaraProviderIdentity.js";
import { expectProviderLaunchCleanup } from "../../support/process/expectProviderLaunchCleanup.js";

const it = test.skipIf(process.platform === "win32");

const stubPid = async (args: string): Promise<number> => {
  for (;;) {
    try {
      return Number(await readFile(`${args}.pid`, "utf8"));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
};

/** A rule file under a directory whose name holds a colon, as `a:b`. */
const colonRule = async (root: string, name: string): Promise<string> => {
  const directory = join(root, `rea-yara-ns:rea-yara-split-${randomUUID()}`);
  await mkdir(directory);
  const rule = join(directory, "rule.yar");
  await writeFile(rule, `rule ${name} { condition: true }\n`);
  return rule;
};

const fixture = async (mode: string) => {
  const root = await createTestTempDirectory("rea-yara-provider-");
  const command = await writeYaraStub(root);
  const sample = join(root, "sample.bin");
  await writeFile(sample, SAMPLE);
  const rule = join(root, "packers.yar");
  await writeFile(rule, RULE);
  const args = join(root, "args.json");
  const service = stubService(command, {
    ...process.env,
    YARA_STUB_MODE: mode,
    YARA_STUB_ARGS: args,
  });
  return { root, command, sample, rule, args, service };
};

describe("inspect_yara_matches with a yara stand-in", () => {
  it("binds matches to the file and rule digests and passes argv without a shell", async () => {
    const { sample, rule, args, service } = await fixture("match");
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = yaraMatchesSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
      cwd: string;
    };
    expect(recorded.args.slice(0, 5)).toEqual(["-s", "-L", "-m", "-g", "-q"]);
    const snapshotRuleArg = recorded.args[5]!;
    const snapshotTarget = recorded.args[6]!;
    expect(snapshotRuleArg).toMatch(/^rea:.+rule-0\.yar$/u);
    expect(snapshotRuleArg).not.toBe(`rea:${rule}`);
    expect(snapshotTarget).not.toBe(sample);
    expect(recorded.cwd).toBe(parse(snapshotTarget).root);
    // The owned snapshot directory is removed before inspect returns.
    await expect(stat(dirname(snapshotTarget))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(report.artifact).toEqual({
      path: sample,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      bytes: SAMPLE.length,
    });
    expect(report.rule_files).toEqual([
      {
        path: rule,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        bytes: Buffer.byteLength(RULE),
      },
    ]);
    expect(report.matches).toEqual([
      {
        rule: "Packed",
        tags: ["packer", "upx"],
        meta: [
          { identifier: "author", type: "string", value: "Analyst" },
          { identifier: "score", type: "integer", value: 7 },
        ],
        string_match_count: 2,
        strings: [
          {
            identifier: "$mz",
            file_offset: 0,
            length: 4,
            data: "MZ\\x90\\x00",
          },
          { identifier: "$upx", file_offset: 16, length: 3, data: "UPX" },
        ],
      },
      { rule: "Plain", tags: [], meta: [], string_match_count: 0, strings: [] },
    ]);
    expect(report.coverage).toEqual({
      status: "complete",
      matched_rules: 2,
      string_matches: 2,
      listed_string_matches: 2,
    });
    expect(report.warnings).toEqual([
      expect.stringContaining('string "$a" may slow down scanning'),
    ]);
    expect(report.limits).toEqual({
      max_matches: { value: 256, source: "default" },
      max_output_bytes: { value: 64 * 1024 * 1024, source: "default" },
      command_timeout_ms: { value: 60_000, source: "default" },
      max_file_bytes: 2 * 1024 * 1024 * 1024,
    });
    expect(result.value.subject).toMatchObject({
      local_path: sample,
      identity: { sha256: report.artifact.sha256 },
    });
    expect(result.value.locations).toEqual([
      { kind: "artifact-path", path: sample },
      { kind: "artifact-path", path: rule },
    ]);
    expect(result.value.provider.id).toBe("yara.command");
  });

  it("passes fast_scan as -f", async () => {
    const { sample, rule, args, service } = await fixture("match");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule],
      fast_scan: true,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(args, "utf8")).args).toContain("-f");
    if (result.ok)
      expect(result.value.limitations).toContainEqual(
        expect.stringContaining("lower bounds"),
      );
  });

  it("lists up to max_matches and keeps the counts", async () => {
    const { sample, rule, service } = await fixture("many");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule],
      max_matches: 10,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const report = yaraMatchesSchema.parse(result.value.normalized_result);
    expect(report.coverage).toEqual({
      status: "partial",
      matched_rules: 1,
      string_matches: 50,
      listed_string_matches: 10,
    });
    expect(report.matches[0]?.string_match_count).toBe(50);
    expect(report.matches[0]?.strings).toHaveLength(10);
    expect(report.limits.max_matches).toEqual({ value: 10, source: "request" });
    expect(report.limitations).toContainEqual(
      expect.stringContaining("40 of 50 string matches"),
    );
  });

  it("uses the launch seed when the call omits a control", async () => {
    const root = await fixture("many");
    const service = stubService(root.command, {
      ...process.env,
      YARA_STUB_MODE: "many",
      REA_YARA_MAX_MATCHES: "5",
    });
    const result = await service.inspect({
      path: root.sample,
      rule_paths: [root.rule],
    });
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(
        yaraMatchesSchema.parse(result.value.normalized_result).limits
          .max_matches,
      ).toEqual({ value: 5, source: "setting" });
  });

  it("refuses an invalid launch seed instead of using the default", async () => {
    const root = await fixture("many");
    const service = stubService(root.command, {
      ...process.env,
      REA_YARA_MAX_MATCHES: "0",
    });
    const result = await service.inspect({
      path: root.sample,
      rule_paths: [root.rule],
    });
    expect(!result.ok && result.error._tag).toBe("ConfigurationError");
  });

  it("returns a rule compile error as an input error naming the rule file", async () => {
    const { sample, rule, service } = await fixture("compile");
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      conformsToInputContract: true,
      issues: [
        {
          path: ["rule_paths", 0],
          reason: "invalid_value",
          message: `${rule}(3): rule "Bad": undefined identifier "nope"`,
        },
      ],
      remediationAction: expect.stringContaining(
        "import the module that provides it",
      ),
    });
  });

  it("does not report a scan error as a rule error", async () => {
    const { sample, rule, service } = await fixture("scan-error");
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error._tag).not.toBe("AnalysisInputError");
  });

  it("refuses stdout that is not yara match output", async () => {
    const { sample, rule, service } = await fixture("garbage");
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(!result.ok && result.error._tag).toBe("AnalysisOutputError");
  });

  it("preserves malformed yara output as primary error when process cleanup fails", async () => {
    const { command, sample, rule } = await fixture("garbage");
    let cleanupAttempts = 0;
    const launcher: YaraLauncher = async (spawn) => {
      const launched = await interpreterLauncher(spawn);
      return {
        ...launched,
        cleanup: async () => {
          cleanupAttempts += 1;
          if (cleanupAttempts === 1) {
            return {
              cleaned: false,
              reason: "injected yara process cleanup failure",
            };
          }
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "garbage" },
      launcher,
    );
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cleanupIncomplete).toBe(true);
    const primary = primaryAnalysisError(result.error);
    expect(primary._tag).toBe("AnalysisOutputError");
    expect(primary.message).toContain("not a documented match line");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        cleanup: "incomplete",
      },
    });
    await expect(service.close()).resolves.toBeUndefined();
    expect(cleanupAttempts).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(resolvedAnalysisError(result.error)).toBe(primary);
  });

  it("preserves malformed yara output as primary error when cancelled during process cleanup", async () => {
    const { command, sample, rule } = await fixture("garbage");
    const controller = new AbortController();
    const launcher: YaraLauncher = async (spawn) => {
      const launched = await interpreterLauncher(spawn);
      return {
        ...launched,
        cleanup: async () => {
          controller.abort("cancelled during process cleanup");
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "garbage" },
      launcher,
    );
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisOutputError");
    expect(result.error.message).toContain("not a documented match line");
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.secondaryFailures).toEqual([
      expect.objectContaining({ _tag: "AnalysisCancelledError" }),
    ]);
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        secondary_failures: [expect.objectContaining({ code: "cancelled" })],
      },
    });
  });

  it("stops output beyond max_output_bytes with the setting as its limit", async () => {
    const { sample, rule, service } = await fixture("flood");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule],
      max_output_bytes: 4096,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: expect.objectContaining({
        setting: "yara.max_output_bytes",
        effective_value: 4096,
      }),
    });
  });

  it("stops a scan at command_timeout_ms", async () => {
    const { sample, rule, args, service } = await fixture("hang");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule],
      command_timeout_ms: 300,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisTimeoutError",
      limit: expect.objectContaining({
        setting: "yara.command_timeout_ms",
        effective_value: 300,
      }),
    });
    expect(result.error.cleanupIncomplete).toBe(false);
    await expectProviderLaunchCleanup([
      { pid: await stubPid(args), cwd: undefined },
    ]);
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("cancels a running scan and leaves nothing to clean up", async () => {
    const { sample, rule, args, service } = await fixture("hang");
    const controller = new AbortController();
    const pending = service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    const pid = await stubPid(args);
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("retains a failed process cleanup and retries it before the next scan", async () => {
    const { command, sample, rule, args } = await fixture("hang");
    let attempts = 0;
    const launcher: YaraLauncher = async (spawn) => {
      const launched = await interpreterLauncher(spawn);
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
      { ...process.env, YARA_STUB_MODE: "hang", YARA_STUB_ARGS: args },
      launcher,
    );
    const first = await service.inspect({
      path: sample,
      rule_paths: [rule],
      command_timeout_ms: 300,
    });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.cleanupIncomplete).toBe(true);
    const pid = await stubPid(args);
    const second = await service.inspect({
      path: sample,
      rule_paths: [rule],
      command_timeout_ms: 300,
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error._tag).toBe("AnalysisTimeoutError");
    expect(second.error.cleanupIncomplete).toBe(false);
    await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("compiles the hashed rule path even when it contains a colon", async () => {
    const { root, command, sample, args } = await fixture("resolve");
    const rule = await colonRule(root, "ColonRule");
    const service = stubService(command, {
      ...process.env,
      YARA_STUB_MODE: "resolve",
      YARA_STUB_ARGS: args,
    });
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = yaraMatchesSchema.parse(result.value.normalized_result);
    expect(report.matches.map((match) => match.rule)).toEqual(["ColonRule"]);
    expect(report.rule_files.map((file) => file.path)).toEqual([rule]);
  });

  it("never compiles another file when a colon rule path is replaced after hashing", async () => {
    const { root, command, sample, args } = await fixture("resolve");
    const rule = await colonRule(root, "HashedRule");
    const planted: string[] = [];
    // Between hashing and launch the selected file disappears and a file
    // appears where yara's NAMESPACE:FILE split of a bare path would point.
    const launcher: YaraLauncher = async (spawn) => {
      await rm(rule);
      const split = rule.slice(rule.indexOf(":") + 1);
      const decoy = resolve(spawn.cwd ?? process.cwd(), split);
      try {
        await mkdir(dirname(decoy));
        planted.push(dirname(decoy));
        await writeFile(decoy, "rule DecoyRule { condition: true }\n");
      } catch {
        // A working directory REA chose may not be writable; nothing to plant.
      }
      return interpreterLauncher(spawn);
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "resolve", YARA_STUB_ARGS: args },
      launcher,
    );
    try {
      const result = await service.inspect({
        path: sample,
        rule_paths: [rule],
      });
      // Because yara compiles the owned snapshot bound to the hashed digest,
      // deleting the original rule path and planting a decoy after hashing
      // still compiles HashedRule and never DecoyRule.
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const report = yaraMatchesSchema.parse(result.value.normalized_result);
      expect(report.matches.map((match) => match.rule)).toEqual(["HashedRule"]);
      expect(report.rule_files.map((file) => file.path)).toEqual([rule]);
    } finally {
      await Promise.all(
        planted.map((path) => rm(path, { recursive: true, force: true })),
      );
    }
  });

  it("scans the owned snapshot even when a parent directory is swapped before yara opens the file", async () => {
    const { root, command, args } = await fixture("resolve");
    const liveDir = join(root, "live");
    const decoyDir = join(root, "decoy");
    const backupDir = join(root, "backup");
    await mkdir(liveDir);
    await mkdir(decoyDir);
    const liveSample = join(liveDir, "sample.bin");
    const liveRule = join(liveDir, "rules.yar");
    await writeFile(liveSample, SAMPLE);
    await writeFile(liveRule, "rule HashedRule { condition: true }\n");
    await writeFile(join(decoyDir, "sample.bin"), "DECOY BYTES");
    await writeFile(
      join(decoyDir, "rules.yar"),
      "rule SwappedRule { condition: true }\n",
    );
    let swapped = false;
    const launcher: YaraLauncher = async (spawn) => {
      // Simulate a POSIX parent-directory rename TOCTOU between hashing and
      // yara opening the paths; restore the directory in finally below.
      await rename(liveDir, backupDir);
      await rename(decoyDir, liveDir);
      swapped = true;
      return interpreterLauncher(spawn);
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "resolve", YARA_STUB_ARGS: args },
      launcher,
    );
    try {
      const result = await service.inspect({
        path: liveSample,
        rule_paths: [liveRule],
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const report = yaraMatchesSchema.parse(result.value.normalized_result);
      expect(report.matches.map((match) => match.rule)).toEqual(["HashedRule"]);
      expect(report.artifact).toEqual({
        path: liveSample,
        sha256: createHash("sha256").update(SAMPLE).digest("hex"),
        bytes: SAMPLE.length,
      });
      expect(report.rule_files).toEqual([
        {
          path: liveRule,
          sha256: createHash("sha256")
            .update("rule HashedRule { condition: true }\n")
            .digest("hex"),
          bytes: Buffer.byteLength("rule HashedRule { condition: true }\n"),
        },
      ]);
    } finally {
      if (swapped) {
        await rename(liveDir, decoyDir);
        await rename(backupDir, liveDir);
      }
    }
  });

  it("refuses rule files with include directives before starting yara, naming each one", async () => {
    const { root, sample, args, service } = await fixture("resolve");
    const rulesDir = join(root, "rules");
    await mkdir(rulesDir);
    await writeFile(
      join(rulesDir, "common.yar"),
      "rule CommonRule { condition: true }\n",
    );
    // Only lines 3 and 8 hold directives yara's lexer acts on; the others
    // spell `include` inside a comment, string, regex or longer token.
    const mainRule = join(rulesDir, "main.yar");
    await writeFile(
      mainRule,
      [
        '// include "line-comment.yar"',
        '/* include "block-comment.yar" */',
        'include "common.yar"',
        "rule MainRule {",
        '  strings: $a = "include \\"str.yar\\"" $r = /include "re.yar"/i',
        "  condition: $a or $r or $include or xinclude",
        "}",
        '  include\t"second.yar"',
        "",
      ].join("\n"),
    );
    const otherRule = join(rulesDir, "other.yar");
    await writeFile(
      otherRule,
      'rule Other { condition: 0xABinclude "third.yar" }\n',
    );
    const plainRule = join(rulesDir, "plain.yar");
    await writeFile(plainRule, "rule Plain { condition: true }\n");
    const result = await service.inspect({
      path: sample,
      rule_paths: [mainRule, plainRule, otherRule],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      conformsToInputContract: true,
      issues: [
        {
          path: ["rule_paths", 0],
          reason: "invalid_value",
          message: `${mainRule}(3:1): include "common.yar"; included files are not hashed into this Evidence.`,
        },
        {
          path: ["rule_paths", 0],
          reason: "invalid_value",
          message: `${mainRule}(8:3): include "second.yar"; included files are not hashed into this Evidence.`,
        },
        {
          path: ["rule_paths", 2],
          reason: "invalid_value",
          message: `${otherRule}(1:29): include "third.yar"; included files are not hashed into this Evidence.`,
        },
      ],
      remediationAction: expect.stringContaining(
        "pass the included file as another rule_paths entry",
      ),
      diagnostics: {
        include_directives: [
          {
            rule_path_index: 0,
            total: 2,
            listed: [
              { line: 3, column: 1, path: "common.yar" },
              { line: 8, column: 3, path: "second.yar" },
            ],
          },
          {
            rule_path_index: 2,
            total: 1,
            listed: [{ line: 1, column: 29, path: "third.yar" }],
          },
        ],
      },
    });
    // yara never started.
    await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("scans the included file once it is passed as another rule file", async () => {
    const { root, sample, service } = await fixture("resolve");
    const rulesDir = join(root, "rules");
    await mkdir(rulesDir);
    const common = join(rulesDir, "common.yar");
    await writeFile(common, "rule CommonRule { condition: true }\n");
    const mainRule = join(rulesDir, "main.yar");
    const mainText = "rule MainRule { condition: CommonRule }\n";
    await writeFile(mainRule, mainText);
    const result = await service.inspect({
      path: sample,
      rule_paths: [common, mainRule],
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = yaraMatchesSchema.parse(result.value.normalized_result);
    expect(report.matches.map((match) => match.rule)).toEqual([
      "CommonRule",
      "MainRule",
    ]);
    expect(report.rule_files.map((file) => file.path)).toEqual([
      common,
      mainRule,
    ]);
  });

  it("gives a duplicated string the scope-aware duplicate repair", async () => {
    const { sample, rule, service } = await fixture("duplicate-string");
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["rule_paths", 0],
          message: `${rule}(4): rule "Dup": duplicated string identifier "$a"`,
        },
      ],
      remediationAction: expect.stringContaining(
        "string, tag and metadata identifiers within their rule",
      ),
      diagnostics: { compile_errors: [{ kind: "duplicate", rule: "Dup" }] },
    });
  });

  it("retains completed Evidence and retries failed snapshot directory cleanup before the next scan", async () => {
    const { command, sample, rule } = await fixture("match");
    let firstRootPath: string | undefined;
    let firstCloseAttempts = 0;
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "match" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      createRuntime: async () => {
        const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
        if (firstRootPath !== undefined) return real;
        firstRootPath = real.path;
        return {
          path: real.path,
          close: async () => {
            firstCloseAttempts += 1;
            if (firstCloseAttempts === 1)
              throw new Error("injected snapshot root cleanup failure");
            return real.close();
          },
        };
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const first = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.cleanupIncomplete).toBe(true);
    expect(firstRootPath).toBeDefined();
    // Completed matches survive failed snapshot cleanup as full Evidence.
    const partialEvidence = first.error.partialObservation as {
      normalized_result?: unknown;
      operation?: string;
    };
    expect(partialEvidence?.operation).toBe("inspect_yara_matches");
    const retainedReport = yaraMatchesSchema.parse(
      partialEvidence?.normalized_result,
    );
    expect(retainedReport.matches.map((match) => match.rule)).toEqual([
      "Packed",
      "Plain",
    ]);
    // Second scan retries removing the retained snapshot root before proceeding.
    const second = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(firstCloseAttempts).toBe(2);
    expect(first.error.cleanupIncomplete).toBe(false);
    await expect(stat(firstRootPath!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("retains completed Evidence when cancelled during snapshot directory removal", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "match" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      createRuntime: async () => {
        const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
        return {
          path: real.path,
          close: async () => {
            controller.abort("cancelled during cleanup");
            return real.close();
          },
        };
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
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
    expect(partialEvidence?.operation).toBe("inspect_yara_matches");
    const retainedReport = yaraMatchesSchema.parse(
      partialEvidence?.normalized_result,
    );
    expect(retainedReport.matches.map((match) => match.rule)).toEqual([
      "Packed",
      "Plain",
    ]);
  });

  it("preserves primary error and attaches caller cancellation when cancelled during snapshot directory removal", async () => {
    const { command, sample, rule } = await fixture("compile");
    const controller = new AbortController();
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "compile" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      createRuntime: async () => {
        const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
        return {
          path: real.path,
          close: async () => {
            controller.abort("cancelled during snapshot removal");
            return real.close();
          },
        };
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisInputError");
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.secondaryFailures).toEqual([
      expect.objectContaining({ _tag: "AnalysisCancelledError" }),
    ]);
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        secondary_failures: [expect.objectContaining({ code: "cancelled" })],
      },
    });
  });

  it("preserves primary error, cleanup failure, and caller cancellation when snapshot removal fails while cancelled", async () => {
    const { command, sample, rule } = await fixture("compile");
    const controller = new AbortController();
    let closeAttempts = 0;
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "compile" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      createRuntime: async () => {
        const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
        return {
          path: real.path,
          close: async () => {
            closeAttempts += 1;
            if (closeAttempts === 1) {
              controller.abort("cancelled during failing snapshot removal");
              throw new Error("injected snapshot removal failure");
            }
            return real.close();
          },
        };
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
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
    expect(closeAttempts).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
  });

  it("retains completed Evidence when yara process cleanup fails and retries cleanup on close", async () => {
    const { command, sample, rule } = await fixture("match");
    let cleanupAttempts = 0;
    const launcher: YaraLauncher = async (spawn) => {
      const launched = await interpreterLauncher(spawn);
      return {
        ...launched,
        cleanup: async () => {
          cleanupAttempts += 1;
          if (cleanupAttempts === 1) {
            return {
              cleaned: false,
              reason: "injected yara process cleanup failure",
            };
          }
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "match" },
      launcher,
    );
    const first = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.cleanupIncomplete).toBe(true);
    const partialEvidence = first.error.partialObservation as {
      normalized_result?: unknown;
      operation?: string;
    };
    expect(partialEvidence?.operation).toBe("inspect_yara_matches");
    const retainedReport = yaraMatchesSchema.parse(
      partialEvidence?.normalized_result,
    );
    expect(retainedReport.matches.map((match) => match.rule)).toEqual([
      "Packed",
      "Plain",
    ]);
    await expect(service.close()).resolves.toBeUndefined();
    expect(cleanupAttempts).toBe(2);
    expect(first.error.cleanupIncomplete).toBe(false);
  });

  it("retains completed Evidence when cancelled during yara process cleanup", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    const launcher: YaraLauncher = async (spawn) => {
      const launched = await interpreterLauncher(spawn);
      return {
        ...launched,
        cleanup: async () => {
          controller.abort("cancelled during process cleanup");
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "match" },
      launcher,
    );
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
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
    expect(partialEvidence?.operation).toBe("inspect_yara_matches");
    const retainedReport = yaraMatchesSchema.parse(
      partialEvidence?.normalized_result,
    );
    expect(retainedReport.matches.map((match) => match.rule)).toEqual([
      "Packed",
      "Plain",
    ]);
  });

  it("does not retain unverified matches on process cleanup cancellation when a rule snapshot changed", async () => {
    const { command, sample, rule } = await fixture("mutate-rule");
    const controller = new AbortController();
    const launcher: YaraLauncher = async (spawn) => {
      const launched = await interpreterLauncher(spawn);
      return {
        ...launched,
        cleanup: async () => {
          controller.abort("cancelled during process cleanup");
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, YARA_STUB_MODE: "mutate-rule" },
      launcher,
    );
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    });
  });

  const abortDuringFinalSnapshotVerification = (
    controller: AbortController,
    onAbort: () => void,
  ) => {
    return async (path: string) => {
      const handle = await open(path, "wx", 0o600);
      if (!path.endsWith("target.bin")) return handle;
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "stat") {
            return async (options?: Parameters<typeof target.stat>[0]) => {
              const stats = await target.stat(options);
              return new Proxy(stats, {
                get(statsTarget, statsProperty, statsReceiver) {
                  if (statsProperty === "dev" && !controller.signal.aborted) {
                    onAbort();
                    controller.abort(
                      "cancelled during final snapshot verification",
                    );
                  }
                  const value = Reflect.get(
                    statsTarget,
                    statsProperty,
                    statsReceiver,
                  );
                  return typeof value === "function"
                    ? value.bind(statsTarget)
                    : value;
                },
              });
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
  };

  it("retains completed Evidence when cancelled during final snapshot verification", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    let abortedDuringVerification = false;
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "match" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      openSnapshotFile: abortDuringFinalSnapshotVerification(controller, () => {
        abortedDuringVerification = true;
      }),
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(abortedDuringVerification).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    const partialEvidence = result.error.partialObservation as {
      normalized_result?: unknown;
      operation?: string;
    };
    expect(partialEvidence?.operation).toBe("inspect_yara_matches");
    const retainedReport = yaraMatchesSchema.parse(
      partialEvidence?.normalized_result,
    );
    expect(retainedReport.matches.map((match) => match.rule)).toEqual([
      "Packed",
      "Plain",
    ]);
  });

  it("does not retain unverified matches when cancelled during final snapshot verification after a rule snapshot changed", async () => {
    const { command, sample, rule } = await fixture("mutate-rule");
    const controller = new AbortController();
    let abortedDuringVerification = false;
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "mutate-rule" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      openSnapshotFile: abortDuringFinalSnapshotVerification(controller, () => {
        abortedDuringVerification = true;
      }),
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(abortedDuringVerification).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    });
  });

  it("closes staged file handles before removing the snapshot root and retries in order", async () => {
    const { command, sample, rule } = await fixture("match");
    const events: string[] = [];
    let firstRootPath: string | undefined;
    let failedHandleOnce = false;
    let handleCloseAttempts = 0;
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "match" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      createRuntime: async () => {
        const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
        if (firstRootPath !== undefined) return real;
        firstRootPath = real.path;
        return {
          path: real.path,
          close: async () => {
            events.push("root-close");
            return real.close();
          },
        };
      },
      openSnapshotFile: async (path) => {
        const handle = await open(path, "wx", 0o600);
        if (failedHandleOnce || !path.endsWith("rule-0.yar")) return handle;
        failedHandleOnce = true;
        return new Proxy(handle, {
          get(target, property, receiver) {
            if (property === "close") {
              return async () => {
                handleCloseAttempts += 1;
                if (handleCloseAttempts === 1) {
                  events.push("handle-close-fail");
                  throw new Error("injected staged handle close failure");
                }
                events.push("handle-close-ok");
                return target.close();
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const first = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.cleanupIncomplete).toBe(true);
    // The snapshot root must NOT be removed while a child handle failed to close.
    expect(events).toEqual(["handle-close-fail"]);
    expect(firstRootPath).toBeDefined();
    await expect(stat(firstRootPath!)).resolves.toBeDefined();
    // Retry on close() must close the handle first, then remove the root.
    await expect(service.close()).resolves.toBeUndefined();
    expect(events).toEqual([
      "handle-close-fail",
      "handle-close-ok",
      "root-close",
    ]);
    expect(first.error.cleanupIncomplete).toBe(false);
    await expect(stat(firstRootPath!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("retains completed target file identity when target snapshot handle close fails", async () => {
    const { command, sample, rule } = await fixture("match");
    let failedCloseOnce = false;
    let closeAttempts = 0;
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "match" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      openSnapshotFile: async (path) => {
        const handle = await open(path, "wx", 0o600);
        if (failedCloseOnce || !path.endsWith("target.bin")) return handle;
        failedCloseOnce = true;
        return new Proxy(handle, {
          get(target, property, receiver) {
            if (property === "close") {
              return async () => {
                closeAttempts += 1;
                if (closeAttempts === 1)
                  throw new Error("injected target handle close failure");
                return target.close();
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    });
    await expect(service.close()).resolves.toBeUndefined();
    expect(closeAttempts).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
  });

  it("retains completed target file identity when cancelled during target snapshot handle close", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    const provider = new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: "match" },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      openSnapshotFile: async (path) => {
        const handle = await open(path, "wx", 0o600);
        if (!path.endsWith("target.bin")) return handle;
        return new Proxy(handle, {
          get(target, property, receiver) {
            if (property === "close") {
              return async () => {
                controller.abort("cancelled during target handle close");
                return target.close();
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    const service = new YaraMatchesService(provider, process.env);
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    });
  });

  it("retains completed rule identity when rule source handle close fails", async () => {
    const { root, command, sample, rule } = await fixture("match");
    const secondText = "rule Second { condition: true }\n";
    const second = join(root, "second.yar");
    await writeFile(second, secondText);
    const secondStat = await stat(second, { bigint: true });
    let closeAttempts = 0;
    const nativeClose = OwnedFileHandle.prototype.close;
    const closeSpy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (this.handle.fd >= 0) {
          const current = await this.handle.stat({ bigint: true });
          if (
            current.dev === secondStat.dev &&
            current.ino === secondStat.ino
          ) {
            closeAttempts += 1;
            if (closeAttempts === 1)
              throw new Error("injected rule source handle close failure");
          }
        }
        return nativeClose.call(this);
      });
    const service = stubService(command, {
      ...process.env,
      YARA_STUB_MODE: "match",
    });
    try {
      const result = await service.inspect({
        path: sample,
        rule_paths: [rule, second],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.cleanupIncomplete).toBe(true);
      const expectedSecondObservation = {
        kind: "file-snapshot-hash",
        path: second,
        sha256: createHash("sha256").update(secondText).digest("hex"),
        bytes: Buffer.byteLength(secondText),
      };
      const expectedFirstRuleObservation = {
        argument: "rule_paths[0]",
        observation: {
          kind: "file-snapshot-hash",
          path: rule,
          sha256: createHash("sha256").update(RULE).digest("hex"),
          bytes: Buffer.byteLength(RULE),
        },
      };
      expect(result.error.partialObservation).toEqual(
        expectedSecondObservation,
      );
      expect(result.error.argumentObservations).toEqual([
        expectedFirstRuleObservation,
      ]);
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: {
          partial_observation: expectedSecondObservation,
          argument_observations: [expectedFirstRuleObservation],
        },
      });
      await expect(service.close()).resolves.toBeUndefined();
      expect(closeAttempts).toBe(2);
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      closeSpy.mockRestore();
      await service.close();
    }
  });

  it("retains completed target identity when target source handle close fails", async () => {
    const { command, sample, rule } = await fixture("match");
    const sampleStat = await stat(sample, { bigint: true });
    let closeAttempts = 0;
    const nativeClose = OwnedFileHandle.prototype.close;
    const closeSpy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (this.handle.fd >= 0) {
          const current = await this.handle.stat({ bigint: true });
          if (
            current.dev === sampleStat.dev &&
            current.ino === sampleStat.ino
          ) {
            closeAttempts += 1;
            if (closeAttempts === 1)
              throw new Error("injected target source handle close failure");
          }
        }
        return nativeClose.call(this);
      });
    const service = stubService(command, {
      ...process.env,
      YARA_STUB_MODE: "match",
    });
    try {
      const result = await service.inspect({
        path: sample,
        rule_paths: [rule],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.cleanupIncomplete).toBe(true);
      const expectedTargetObservation = {
        kind: "file-snapshot-hash",
        path: sample,
        sha256: createHash("sha256").update(SAMPLE).digest("hex"),
        bytes: SAMPLE.length,
      };
      const expectedRuleObservation = {
        argument: "rule_paths[0]",
        observation: {
          kind: "file-snapshot-hash",
          path: rule,
          sha256: createHash("sha256").update(RULE).digest("hex"),
          bytes: Buffer.byteLength(RULE),
        },
      };
      expect(result.error.partialObservation).toEqual(
        expectedTargetObservation,
      );
      expect(result.error.argumentObservations).toEqual([
        expectedRuleObservation,
      ]);
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: {
          partial_observation: expectedTargetObservation,
          argument_observations: [expectedRuleObservation],
        },
      });
      await expect(service.close()).resolves.toBeUndefined();
      expect(closeAttempts).toBe(2);
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      closeSpy.mockRestore();
      await service.close();
    }
  });

  it.each([
    {
      name: "a missing configured path",
      environment: (root: string) => ({
        ...process.env,
        REA_YARA_COMMAND: join(root, "missing-yara"),
      }),
      reason: "was not found or is not an executable file",
    },
    {
      name: "a configured file without execute permission",
      environment: (root: string) => ({
        ...process.env,
        REA_YARA_COMMAND: join(root, "packers.yar"),
      }),
      reason: "was not found or is not an executable file",
    },
    {
      name: "a bare name missing from PATH",
      environment: (root: string) => ({ PATH: root }),
      reason:
        "Neither the yara command nor the YARA-X yr command was found on PATH.",
    },
    {
      // An empty PATH names only the child's working directory, the root.
      name: "a bare name with an explicitly empty PATH",
      environment: () => ({ PATH: "", REA_YARA_COMMAND: "true" }),
      reason: "The yara command true was not found on PATH.",
    },
  ])(
    "refuses $name before copying any selected file",
    async ({ environment, reason }) => {
      const { root, sample, rule } = await fixture("match");
      const createRuntime = vi.spyOn(PrivateRuntimeRoot, "create");
      try {
        const service = createYaraMatchesService(environment(root));
        const result = await service.inspect({
          path: sample,
          rule_paths: [rule],
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(createRuntime).not.toHaveBeenCalled();
        expect(result.error.partialObservation).toBeUndefined();
        expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(result.error.message).toContain(reason);
        expect(result.error.userMessage).toContain("REA_YARA_COMMAND");
        expect(result.error.userMessage).toContain("brew install yara-x");
      } finally {
        createRuntime.mockRestore();
      }
    },
  );

  it("searches Node's default /usr/bin:/bin for a bare name when PATH is unset", async () => {
    const { sample, rule } = await fixture("match");
    // `true` ignores yara's arguments and prints no matches; it exists in
    // /usr/bin on every supported POSIX host.
    const service = createYaraMatchesService({ REA_YARA_COMMAND: "true" });
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("refuses a missing rule file before launching yara", async () => {
    const { root, sample, args, service } = await fixture("match");
    const missing = join(root, "missing.yar");
    const result = await service.inspect({
      path: sample,
      rule_paths: [missing],
    });
    expect(result.ok).toBe(false);
    await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains completed rule identities when a later rule file fails admission", async () => {
    const { root, sample, rule, args, service } = await fixture("match");
    const missing = join(root, "missing.yar");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule, missing],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [expect.objectContaining({ path: ["rule_paths", 1] })],
    });
    expect(result.error.partialObservation).toBeUndefined();
    const expectedRuleObservation = {
      argument: "rule_paths[0]",
      observation: {
        kind: "file-snapshot-hash",
        path: rule,
        sha256: createHash("sha256").update(RULE).digest("hex"),
        bytes: Buffer.byteLength(RULE),
      },
    };
    expect(result.error.argumentObservations).toEqual([
      expectedRuleObservation,
    ]);
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        argument_observations: [expectedRuleObservation],
      },
    });
  });

  it("retains completed rule identities when target admission fails", async () => {
    const { root, rule, args, service } = await fixture("match");
    const secondText = "rule Second { condition: true }\n";
    const second = join(root, "second.yar");
    await writeFile(second, secondText);
    const missingTarget = join(root, "missing-target.bin");
    const result = await service.inspect({
      path: missingTarget,
      rule_paths: [rule, second],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [expect.objectContaining({ path: ["path"] })],
    });
    expect(result.error.partialObservation).toBeUndefined();
    const expectedRuleObservations = [
      {
        argument: "rule_paths[0]",
        observation: {
          kind: "file-snapshot-hash",
          path: rule,
          sha256: createHash("sha256").update(RULE).digest("hex"),
          bytes: Buffer.byteLength(RULE),
        },
      },
      {
        argument: "rule_paths[1]",
        observation: {
          kind: "file-snapshot-hash",
          path: second,
          sha256: createHash("sha256").update(secondText).digest("hex"),
          bytes: Buffer.byteLength(secondText),
        },
      },
    ];
    expect(result.error.argumentObservations).toEqual(expectedRuleObservations);
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        argument_observations: expectedRuleObservations,
      },
    });
  });

  it("refuses a scanned file larger than max_file_bytes with required_value", async () => {
    const { sample, rule, service } = await fixture("match");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule],
      max_file_bytes: 8,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: expect.objectContaining({
        parameter: "max_file_bytes",
        effective_value: 8,
        required_value: Buffer.byteLength(RULE),
      }),
    });
    const largeSampleOnly = await service.inspect({
      path: sample,
      rule_paths: [rule],
      max_file_bytes: Buffer.byteLength(RULE),
    });
    if (SAMPLE.length > Buffer.byteLength(RULE)) {
      expect(largeSampleOnly.ok).toBe(false);
    } else {
      const largeTarget = join(dirname(sample), "large.bin");
      await writeFile(largeTarget, Buffer.alloc(Buffer.byteLength(RULE) + 17));
      const targetResult = await service.inspect({
        path: largeTarget,
        rule_paths: [rule],
        max_file_bytes: Buffer.byteLength(RULE),
      });
      expect(targetResult.ok).toBe(false);
      if (!targetResult.ok) {
        expect(targetResult.error).toMatchObject({
          _tag: "AnalysisResourceConstraintError",
          limit: expect.objectContaining({
            parameter: "max_file_bytes",
            effective_value: Buffer.byteLength(RULE),
            required_value: Buffer.byteLength(RULE) + 17,
          }),
        });
      }
    }
  });

  it("refuses matches when the scanned file changes during the scan", async () => {
    const { sample, rule, service } = await fixture("mutate");
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(!result.ok && result.error._tag).toBe(
      "AnalysisArtifactChangedError",
    );
  });

  it("retains the scanned file's partial_observation when a rule file fails its final check after the scan", async () => {
    const { root, sample, rule, service } = await fixture("mutate-rule");
    const second = join(root, "second.yar");
    await writeFile(second, "rule Second { condition: true }\n");
    const result = await service.inspect({
      path: sample,
      rule_paths: [rule, second],
    });
    expect(result.ok, JSON.stringify(result)).toBe(false);
    if (result.ok) return;
    const expectedObservation = {
      kind: "file-snapshot-hash",
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    };
    expect(result.error).toMatchObject({
      _tag: "AnalysisArtifactChangedError",
      path: second,
      partialObservation: expectedObservation,
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "artifact_changed",
      details: {
        path: second,
        partial_observation: expectedObservation,
      },
    });
  });

  it("refuses paths containing line breaks", async () => {
    const { root, rule, service } = await fixture("match");
    const result = await service.inspect({
      path: join(root, "two\nlines.bin"),
      rule_paths: [rule],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [expect.objectContaining({ path: ["path"] })],
    });
  });

  it("resolves a relative REA_YARA_COMMAND against cwd before launching from root", async () => {
    const { command, sample, rule, args } = await fixture("match");
    const relativeCommand = relative(process.cwd(), command);
    const service = createYaraMatchesService({
      ...process.env,
      REA_YARA_COMMAND: relativeCommand,
      YARA_STUB_MODE: "match",
      YARA_STUB_ARGS: args,
    });
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(await readFile(args, "utf8")).cwd).toBe(
      parse(sample).root,
    );
  });

  test("refuses drive-relative rooted Windows paths across drives before hashing or launching", async () => {
    const launcher = vi.fn<YaraLauncher>();
    const provider = new YaraMatchesProvider({
      environment: {},
      platform: "win32",
      selectCommand: () => ok("C:\\tools\\yara.exe"),
      launcher,
    });
    const settings = {
      max_matches: {
        value: YARA_SETTING_BOUNDS.max_matches.default_value,
        source: "default" as const,
      },
      max_output_bytes: {
        value: YARA_SETTING_BOUNDS.max_output_bytes.default_value,
        source: "default" as const,
      },
      command_timeout_ms: {
        value: YARA_SETTING_BOUNDS.command_timeout_ms.default_value,
        source: "default" as const,
      },
    };
    const crossDriveRule = await provider.inspect({
      input: {
        path: "D:\\samples\\sample.bin",
        rule_paths: ["\\rules\\packers.yar"],
      },
      settings,
    });
    expect(crossDriveRule.ok).toBe(false);
    if (!crossDriveRule.ok) {
      expect(crossDriveRule.error).toMatchObject({
        _tag: "AnalysisInputError",
        conformsToInputContract: true,
        issues: [
          expect.objectContaining({
            path: ["rule_paths", 0],
            reason: "invalid_value",
          }),
        ],
      });
    }
    const rootedTarget = await provider.inspect({
      input: {
        path: "\\samples\\sample.bin",
        rule_paths: ["D:\\rules\\packers.yar"],
      },
      settings,
    });
    expect(rootedTarget.ok).toBe(false);
    if (!rootedTarget.ok) {
      expect(rootedTarget.error).toMatchObject({
        _tag: "AnalysisInputError",
        conformsToInputContract: true,
        issues: [
          expect.objectContaining({
            path: ["path"],
            reason: "invalid_value",
          }),
        ],
      });
    }
    expect(launcher).not.toHaveBeenCalled();
  });
});

/** A `yr` stand-in replaying `recording`, with the recorded rule sources. */
const yaraXFixture = async (
  recording: YaraXRecording,
  rules: readonly (keyof typeof YARA_X_RECORDED_RULES)[],
) => {
  const root = await createTestTempDirectory("rea-yara-x-provider-");
  const command = await writeYaraXStub(root);
  const sample = join(root, "sample.bin");
  await writeFile(sample, SAMPLE);
  const rulePaths: string[] = [];
  for (const name of rules) {
    const path = join(root, `${name}.yar`);
    await writeFile(path, YARA_X_RECORDED_RULES[name]);
    rulePaths.push(path);
  }
  const args = join(root, "args.json");
  const service = stubService(command, {
    ...process.env,
    YR_STUB_RECORDING: JSON.stringify(recording),
    YR_STUB_RULES: JSON.stringify(rules.map((name) => `/snapshot/${name}.yar`)),
    YARA_STUB_ARGS: args,
  });
  return { root, command, sample, rulePaths, args, service };
};

const recordedArgs = async (args: string): Promise<string[]> =>
  (JSON.parse(await readFile(args, "utf8")) as { args: string[] }).args;

describe("inspect_yara_matches with a YARA-X yr stand-in", () => {
  it("runs yr scan for ndjson records and labels the Evidence as YARA-X", async () => {
    const { sample, rulePaths, args, service } = await yaraXFixture(
      YARA_X_RECORDINGS.matches,
      ["matches"],
    );
    const result = await service.inspect({
      path: sample,
      rule_paths: rulePaths,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const argv = await recordedArgs(args);
    expect(argv.slice(0, 6)).toEqual([
      "scan",
      "--output-format=ndjson",
      "--print-strings=512",
      "--print-meta",
      "--print-tags",
      "--disable-console-logs",
    ]);
    expect(argv[6]).toMatch(/^rea:.+rule-0\.yar$/u);
    expect(argv).toHaveLength(8);
    expect(result.value.provider).toEqual({
      id: "yara.command",
      name: "YARA-X yr command",
      version: null,
    });
    const report = yaraMatchesSchema.parse(result.value.normalized_result);
    expect(report.implementation).toBe("yara-x");
    expect(report.matches.map(({ rule }) => rule)).toEqual([
      "Hello",
      "NoMeta",
      "NoStrings",
    ]);
    expect(report.matches[0]!.meta).toContainEqual({
      identifier: "f",
      type: "float",
      value: 3.5,
    });
    expect(report.coverage).toEqual({
      status: "complete",
      matched_rules: 3,
      string_matches: 6,
      listed_string_matches: 6,
    });
    // yr names the snapshot it compiled; the warning names the caller's file.
    expect(report.warnings).toEqual([
      expect.stringContaining(`--> ${rulePaths[0]!}:26:42`),
    ]);
    expect(report.limitations[0]).toContain("YARA-X (yr)");
  });

  it("passes fast_scan as --fast-scan", async () => {
    const { sample, rulePaths, args, service } = await yaraXFixture(
      YARA_X_RECORDINGS.matches,
      ["matches"],
    );
    const result = await service.inspect({
      path: sample,
      rule_paths: rulePaths,
      fast_scan: true,
    });
    expect(result.ok).toBe(true);
    expect(await recordedArgs(args)).toContain("--fast-scan");
  });

  it("fails a scan yr reports an error for even though yr exits 0", async () => {
    const { sample, rulePaths, service } = await yaraXFixture(
      YARA_X_RECORDINGS.unreadable,
      ["matches"],
    );
    const result = await service.inspect({
      path: sample,
      rule_paths: rulePaths,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("ProviderAdapterError");
    expect(result.error.diagnostics).toMatchObject({
      exit_code: 0,
      reported_errors: [expect.stringContaining(`scanning "${sample}"`)],
      scan_errors: [
        `can not open \`${sample}\`: Permission denied (os error 13)`,
      ],
    });
    expect(
      (result.error.partialObservation as { matches?: unknown } | undefined)
        ?.matches,
    ).toBeUndefined();
  });

  it("maps yr compile errors to the selected rule files", async () => {
    const { sample, rulePaths, service } = await yaraXFixture(
      YARA_X_RECORDINGS.two,
      ["syntax", "undefined"],
    );
    const result = await service.inspect({
      path: sample,
      rule_paths: rulePaths,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["rule_paths", 0],
          message: `${rulePaths[0]!}(2): syntax error: expecting operator or \`}\`, found end of file`,
        },
        {
          path: ["rule_paths", 1],
          message: `${rulePaths[1]!}(1): unknown identifier \`foo\`: this identifier has not been declared`,
        },
      ],
    });
    expect(result.error.userMessage).toMatch(/^yr could not compile/u);
    expect(result.error.diagnostics).toMatchObject({
      compile_errors: [{ kind: "syntax" }, { kind: "undefined" }],
    });
  });

  it("refuses output that is not yr's record form", async () => {
    const { sample, rulePaths, service } = await yaraXFixture(
      { ...YARA_X_RECORDINGS.matches, stdout: "Hello /snapshot/matches.bin\n" },
      ["matches"],
    );
    const result = await service.inspect({
      path: sample,
      rule_paths: rulePaths,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisOutputError");
    expect(result.error.message).toContain(
      "yr stdout record 1 is not a documented match record: stdout is not a sequence of JSON records.",
    );
  });

  it("refuses an include only YARA-X acts on before yr starts", async () => {
    // yara 4.x needs a space between include and the path; YARA-X does not.
    const source = 'rule A { condition: true }\ninclude"other.yar"\n';
    const yaraX = await yaraXFixture(YARA_X_RECORDINGS.matches, []);
    const rule = join(yaraX.root, "glued.yar");
    await writeFile(rule, source);
    const refused = await yaraX.service.inspect({
      path: yaraX.sample,
      rule_paths: [rule],
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.diagnostics).toMatchObject({
      include_directives: [
        {
          rule_path_index: 0,
          total: 1,
          listed: [{ line: 2, column: 1, path: "other.yar" }],
        },
      ],
    });
    await expect(readFile(yaraX.args)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const yara = await fixture("resolve");
    const classic = join(yara.root, "glued.yar");
    await writeFile(classic, source);
    const launched = await yara.service.inspect({
      path: yara.sample,
      rule_paths: [classic],
    });
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
  });
});

describe("selecting the YARA implementation", () => {
  /** A directory holding a copy of `true` under each name; `true` prints no matches. */
  const commandDirectory = async (names: readonly string[]) => {
    const root = await createTestTempDirectory("rea-yara-select-");
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const name of names) {
      const path = join(bin, name);
      await copyFile("/usr/bin/true", path).catch(() =>
        copyFile("/bin/true", path),
      );
      await chmod(path, 0o755);
    }
    const sample = join(root, "sample.bin");
    await writeFile(sample, SAMPLE);
    const rule = join(root, "rule.yar");
    await writeFile(rule, RULE);
    return { bin, sample, rule };
  };

  it.each([
    { names: ["yr"], implementation: "yara-x", name: "YARA-X yr command" },
    { names: ["yara", "yr"], implementation: "yara", name: "yara command" },
    { names: ["yara"], implementation: "yara", name: "yara command" },
  ] as const)(
    "with $names on PATH, runs $implementation",
    async ({ names, implementation, name }) => {
      const { bin, sample, rule } = await commandDirectory(names);
      const service = createYaraMatchesService({ PATH: bin });
      const result = await service.inspect({
        path: sample,
        rule_paths: [rule],
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(
        yaraMatchesSchema.parse(result.value.normalized_result).implementation,
      ).toBe(implementation);
      expect(result.value.provider.name).toBe(name);
      await service.close();
    },
  );

  it("runs REA_YARA_COMMAND named yr as YARA-X, ahead of yara on PATH", async () => {
    const { bin, sample, rule } = await commandDirectory(["yara", "yr"]);
    const service = createYaraMatchesService({
      PATH: bin,
      REA_YARA_COMMAND: join(bin, "yr"),
    });
    const result = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(
      yaraMatchesSchema.parse(result.value.normalized_result).implementation,
    ).toBe("yara-x");
    await service.close();
  });

  test.each([
    ["yr", "linux", "yara-x"],
    ["/opt/homebrew/bin/yr", "darwin", "yara-x"],
    ["/usr/bin/yara", "linux", "yara"],
    ["/usr/local/bin/yr.exe", "linux", "yara"],
    ["/usr/local/bin/yrx", "linux", "yara"],
    ["C:\\tools\\YR.EXE", "win32", "yara-x"],
    ["C:\\tools\\yr.cmd", "win32", "yara-x"],
    ["C:\\tools\\yara64.exe", "win32", "yara"],
  ] as const)("%s on %s runs %s", (command, platform, implementation) => {
    expect(yaraImplementationOf(command, platform)).toBe(implementation);
  });
});
