import { createHash, randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, parse, relative, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { createYaraMatchesService } from "../../../src/composition/yara.js";
import { YaraMatchesService } from "../../../src/application/yara/YaraMatchesService.js";
import {
  primaryAnalysisError,
  resolvedAnalysisError,
  type AnalysisError,
} from "../../../src/domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ok } from "../../../src/domain/result.js";
import {
  YARA_SETTING_BOUNDS,
  yaraMatchesSchema,
} from "../../../src/domain/yara/yaraMatches.js";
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
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { interceptFileCloses } from "../../support/interceptFileCloses.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

const it = test.skipIf(process.platform === "win32");

const colonRule = async (root: string, name: string): Promise<string> => {
  const directory = join(root, `rea-yara-ns:rea-yara-split-${randomUUID()}`);
  await mkdir(directory);
  const rule = join(directory, "rule.yar");
  await writeFile(rule, `rule ${name} { condition: true }\n`);
  return rule;
};

const fixture = async (
  mode: string,
  launcher: YaraLauncher = interpreterLauncher,
) => {
  const root = await createTestTempDirectory("rea-yara-provider-");
  const command = await writeYaraStub(root);
  const sample = join(root, "sample.bin");
  await writeFile(sample, SAMPLE);
  const rule = join(root, "packers.yar");
  await writeFile(rule, RULE);
  const args = join(root, "args.json");
  const service = stubMode(command, mode, launcher, args);
  return { root, command, sample, rule, args, service };
};

const expectRetainedMatches = (error: AnalysisError) => {
  const { operation, normalized_result } = error.partialObservation as Evidence;
  expect(operation).toBe("inspect_yara_matches");
  expect(
    yaraMatchesSchema.parse(normalized_result).matches.map(({ rule }) => rule),
  ).toEqual(["Packed", "Plain"]);
};
type CleanupOutcome = Awaited<ReturnType<typeof cleanupOwnedProcessGroup>>;
const observedCleanupLauncher =
  (onCleanup: () => CleanupOutcome | undefined | void): YaraLauncher =>
  async (spawn) => {
    const launched = await interpreterLauncher(spawn);
    return {
      ...launched,
      cleanup: async () =>
        onCleanup() ?? cleanupOwnedProcessGroup(launched.ownership),
    };
  };
const stubMode = (
  command: string,
  mode: string,
  launcher: YaraLauncher,
  args?: string,
) =>
  stubService(
    command,
    {
      ...process.env,
      YARA_STUB_MODE: mode,
      ...(args === undefined ? {} : { YARA_STUB_ARGS: args }),
    },
    launcher,
  );
const hangingFixture = async (launch: YaraLauncher = interpreterLauncher) => {
  const launches: { pid: number; cwd: undefined }[] = [];
  const setup = await fixture("hang", async (options) => {
    const child = await launch(options);
    launches.push({ pid: child.ownership.processGroupId, cwd: undefined });
    return child;
  });
  return { ...setup, launches };
};

const snapshotService = (
  command: string,
  mode: string,
  hooks: Pick<
    ConstructorParameters<typeof YaraMatchesProvider>[0],
    "createRuntime" | "openSnapshotFile"
  >,
) =>
  new YaraMatchesService(
    new YaraMatchesProvider({
      environment: { ...process.env, YARA_STUB_MODE: mode },
      selectCommand: () => ok(command),
      launcher: interpreterLauncher,
      ...hooks,
    }),
    process.env,
  );
const observedSnapshotService = (
  command: string,
  mode: string,
  onClose: () => void,
) =>
  snapshotService(command, mode, {
    createRuntime: async () => {
      const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
      return {
        path: real.path,
        close: async () => {
          onClose();
          return real.close();
        },
      };
    },
  });
const withClose = (
  handle: FileHandle,
  close: (target: FileHandle) => Promise<void>,
): FileHandle =>
  new Proxy(handle, {
    get(target, property, receiver) {
      if (property === "close") return () => close(target);
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
const snapshotHash = (path: string, data: string | Buffer) => ({
  kind: "file-snapshot-hash",
  path,
  sha256: createHash("sha256").update(data).digest("hex"),
  bytes: Buffer.byteLength(data),
});
type Inspection = ReturnType<YaraMatchesService["inspect"]>;
const refusal = async (inspection: Inspection): Promise<AnalysisError> => {
  const result = await inspection;
  if (result.ok) throw new Error("Expected the scan to be refused");
  return result.error;
};
const scan = async (inspection: Inspection) => {
  const result = await inspection;
  if (!result.ok) throw result.error;
  return {
    evidence: result.value,
    report: yaraMatchesSchema.parse(result.value.normalized_result),
  };
};

describe("inspect_yara_matches with a yara stand-in", () => {
  it("binds matches to the file and rule digests and passes argv without a shell", async () => {
    const { sample, rule, args, service } = await fixture("match");
    const { evidence, report } = await scan(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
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
    expect(evidence.subject).toMatchObject({
      local_path: sample,
      identity: { sha256: report.artifact.sha256 },
    });
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path: sample },
      { kind: "artifact-path", path: rule },
    ]);
    expect(evidence.provider.id).toBe("yara.command");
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
      expect(result.value.limitations).toContain(
        "Fast scanning may omit repeated string matches, so string match counts are lower bounds.",
      );
  });

  it("lists up to max_matches and keeps the counts", async () => {
    const { sample, rule, service } = await fixture("many");
    const { report } = await scan(
      service.inspect({
        path: sample,
        rule_paths: [rule],
        max_matches: 10,
      }),
    );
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
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error).toMatchObject({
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
    const launcher = observedCleanupLauncher(() => {
      cleanupAttempts += 1;
      return cleanupAttempts === 1
        ? { cleaned: false, reason: "injected yara process cleanup failure" }
        : undefined;
    });
    const service = stubMode(command, "garbage", launcher);
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error.cleanupIncomplete).toBe(true);
    const primary = primaryAnalysisError(error);
    expect(primary._tag).toBe("AnalysisOutputError");
    expect(primary.message).toContain("not a documented match line");
    expect(projectAnalysisError(error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        cleanup: "incomplete",
      },
    });
    await expect(service.close()).resolves.toBeUndefined();
    expect(cleanupAttempts).toBe(2);
    expect(error.cleanupIncomplete).toBe(false);
    expect(resolvedAnalysisError(error)).toBe(primary);
  });

  it("preserves malformed yara output as primary error when cancelled during process cleanup", async () => {
    const { command, sample, rule } = await fixture("garbage");
    const controller = new AbortController();
    const launcher = observedCleanupLauncher(() =>
      controller.abort("cancelled during process cleanup"),
    );
    const service = stubMode(command, "garbage", launcher);
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error._tag).toBe("AnalysisOutputError");
    expect(error.message).toContain("not a documented match line");
    expect(error.cleanupIncomplete).toBe(false);
    expect(error.secondaryFailures).toEqual([
      expect.objectContaining({ _tag: "AnalysisCancelledError" }),
    ]);
    expect(projectAnalysisError(error)).toMatchObject({
      details: {
        secondary_failures: [expect.objectContaining({ code: "cancelled" })],
      },
    });
  });

  it("stops output beyond max_output_bytes with the setting as its limit", async () => {
    const { sample, rule, service } = await fixture("flood");
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [rule],
        max_output_bytes: 4096,
      }),
    );
    expect(error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: expect.objectContaining({
        setting: "yara.max_output_bytes",
        effective_value: 4096,
      }),
    });
  });

  it("stops a scan at command_timeout_ms", async () => {
    const { sample, rule, launches, service } = await hangingFixture();
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [rule],
        command_timeout_ms: 300,
      }),
    );
    expect(error).toMatchObject({
      _tag: "AnalysisTimeoutError",
      limit: expect.objectContaining({
        setting: "yara.command_timeout_ms",
        effective_value: 300,
      }),
    });
    expect(error.cleanupIncomplete).toBe(false);
    expect(launches).toHaveLength(1);
    await expectProviderLaunchCleanup(launches);
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("cancels a running scan and leaves nothing to clean up", async () => {
    const { sample, rule, args, service } = await fixture("hang");
    const controller = new AbortController();
    const pending = service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    try {
      let pid: number;
      let result: Awaited<typeof pending>;
      try {
        pid = await waitForTestPidFile(`${args}.pid`, 10_000);
      } finally {
        controller.abort();
        result = await pending;
      }
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cleanupIncomplete).toBe(false);
      await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    } finally {
      await expect(service.close()).resolves.toBeUndefined();
    }
  });

  it("retains a failed process cleanup and retries it before the next scan", async () => {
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
    const { sample, rule, service, launches } = await hangingFixture(launcher);
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [rule],
        command_timeout_ms: 300,
      }),
    );
    expect(error.cleanupIncomplete).toBe(true);
    expect(launches).toHaveLength(1);
    const second = await service.inspect({
      path: sample,
      rule_paths: [rule],
      command_timeout_ms: 300,
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error._tag).toBe("AnalysisTimeoutError");
    expect(second.error.cleanupIncomplete).toBe(false);
    expect(launches).toHaveLength(2);
    await expectProviderLaunchCleanup(launches);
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
    const { report } = await scan(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(report.matches.map((match) => match.rule)).toEqual(["ColonRule"]);
    expect(report.rule_files.map((file) => file.path)).toEqual([rule]);
  });

  it("restores a rule path containing dollar patterns literally in diagnostics", async () => {
    const { root, command, sample, args } = await fixture("match");
    const directory = join(root, "literal$&rules");
    await mkdir(directory);
    const rule = join(directory, "packers.yar");
    await writeFile(rule, RULE);
    const service = stubService(command, {
      ...process.env,
      YARA_STUB_MODE: "match",
      YARA_STUB_ARGS: args,
    });
    const { report } = await scan(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(report.warnings).toEqual([
      expect.stringContaining(
        `in ${rule}(2): string "$a" may slow down scanning`,
      ),
    ]);
    expect(report.warnings[0]).not.toContain("rule-0.yar");
  });

  it("never compiles another file when a colon rule path is replaced after hashing", async () => {
    const { root, command, sample, args } = await fixture("resolve");
    const rule = await colonRule(root, "HashedRule");
    const planted: string[] = [];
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
    const service = stubMode(command, "resolve", launcher, args);
    try {
      const { report } = await scan(
        service.inspect({ path: sample, rule_paths: [rule] }),
      );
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
      await rename(liveDir, backupDir);
      await rename(decoyDir, liveDir);
      swapped = true;
      return interpreterLauncher(spawn);
    };
    const service = stubMode(command, "resolve", launcher, args);
    try {
      const { report } = await scan(
        service.inspect({
          path: liveSample,
          rule_paths: [liveRule],
        }),
      );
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
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [mainRule, plainRule, otherRule],
      }),
    );
    expect(error.cleanupIncomplete).toBe(false);
    expect(error).toMatchObject({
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
    const { report } = await scan(
      service.inspect({
        path: sample,
        rule_paths: [common, mainRule],
      }),
    );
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
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error).toMatchObject({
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
    const service = snapshotService(command, "match", {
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
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error.cleanupIncomplete).toBe(true);
    expect(firstRootPath).toBeDefined();
    expectRetainedMatches(error);
    const second = await service.inspect({ path: sample, rule_paths: [rule] });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(firstCloseAttempts).toBe(2);
    expect(error.cleanupIncomplete).toBe(false);
    await expect(stat(firstRootPath!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("cancels a scan waiting for retained snapshot cleanup before it starts", async () => {
    const { command, sample, rule } = await fixture("match");
    const gate = phaseGate();
    let closeAttempts = 0;
    const service = snapshotService(command, "match", {
      createRuntime: async () => {
        const real = await PrivateRuntimeRoot.create({ prefix: "rea-yara-" });
        return {
          path: real.path,
          close: async () => {
            closeAttempts += 1;
            if (closeAttempts === 1)
              throw new Error("injected snapshot root cleanup failure");
            if (closeAttempts === 2) await gate.hold();
            return real.close();
          },
        };
      },
    });
    const first = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(first.cleanupIncomplete).toBe(true);
    const controller = new AbortController();
    const reason = new Error(
      "cancel while retained yara snapshot cleanup retries",
    );
    const second = service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    try {
      await gate.reached(second, "retained yara snapshot cleanup");
      controller.abort(reason);
      const outcome = await Promise.race([
        second,
        nextTurn("waiting for retained yara snapshot cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.ok) throw new Error("Expected yara scan cancellation");
      expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
      expect(outcome.error).toMatchObject({
        operation: "inspect_yara_matches",
        cause: reason,
      });
    } finally {
      controller.abort();
      gate.release();
      await second;
    }
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("retains completed Evidence when cancelled during snapshot directory removal", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    const service = observedSnapshotService(command, "match", () => {
      controller.abort("cancelled during cleanup");
    });
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error._tag).toBe("AnalysisCancelledError");
    expect(error.cleanupIncomplete).toBe(false);
    expectRetainedMatches(error);
  });

  it("preserves primary error and attaches caller cancellation when cancelled during snapshot directory removal", async () => {
    const { command, sample, rule } = await fixture("compile");
    const controller = new AbortController();
    const service = observedSnapshotService(command, "compile", () => {
      controller.abort("cancelled during snapshot removal");
    });
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error._tag).toBe("AnalysisInputError");
    expect(error.cleanupIncomplete).toBe(false);
    expect(error.secondaryFailures).toEqual([
      expect.objectContaining({ _tag: "AnalysisCancelledError" }),
    ]);
    expect(projectAnalysisError(error)).toMatchObject({
      details: {
        secondary_failures: [expect.objectContaining({ code: "cancelled" })],
      },
    });
  });

  it("preserves primary error, cleanup failure, and caller cancellation when snapshot removal fails while cancelled", async () => {
    const { command, sample, rule } = await fixture("compile");
    const controller = new AbortController();
    let closeAttempts = 0;
    const service = observedSnapshotService(command, "compile", () => {
      closeAttempts += 1;
      if (closeAttempts === 1) {
        controller.abort("cancelled during failing snapshot removal");
        throw new Error("injected snapshot removal failure");
      }
    });
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error.cleanupIncomplete).toBe(true);
    const primary = primaryAnalysisError(error);
    expect(primary._tag).toBe("AnalysisInputError");
    expect(primary.secondaryFailures).toEqual([
      expect.objectContaining({ _tag: "AnalysisCancelledError" }),
    ]);
    await expect(service.close()).resolves.toBeUndefined();
    expect(closeAttempts).toBe(2);
    expect(error.cleanupIncomplete).toBe(false);
  });

  it("retains completed Evidence when yara process cleanup fails and retries cleanup on close", async () => {
    const { command, sample, rule } = await fixture("match");
    let cleanupAttempts = 0;
    const launcher = observedCleanupLauncher(() => {
      cleanupAttempts += 1;
      return cleanupAttempts === 1
        ? { cleaned: false, reason: "injected yara process cleanup failure" }
        : undefined;
    });
    const service = stubMode(command, "match", launcher);
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error.cleanupIncomplete).toBe(true);
    expectRetainedMatches(error);
    await expect(service.close()).resolves.toBeUndefined();
    expect(cleanupAttempts).toBe(2);
    expect(error.cleanupIncomplete).toBe(false);
  });

  it("retains completed Evidence when cancelled during yara process cleanup", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    const launcher = observedCleanupLauncher(() =>
      controller.abort("cancelled during process cleanup"),
    );
    const service = stubMode(command, "match", launcher);
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error._tag).toBe("AnalysisCancelledError");
    expect(error.cleanupIncomplete).toBe(false);
    expectRetainedMatches(error);
  });

  it("does not retain unverified matches on process cleanup cancellation when a rule snapshot changed", async () => {
    const { command, sample, rule } = await fixture("mutate-rule");
    const controller = new AbortController();
    const launcher = observedCleanupLauncher(() =>
      controller.abort("cancelled during process cleanup"),
    );
    const service = stubMode(command, "mutate-rule", launcher);
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error._tag).toBe("AnalysisCancelledError");
    expect(error.partialObservation).toEqual(snapshotHash(sample, SAMPLE));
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
    const service = snapshotService(command, "match", {
      openSnapshotFile: abortDuringFinalSnapshotVerification(controller, () => {
        abortedDuringVerification = true;
      }),
    });
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(abortedDuringVerification).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    expectRetainedMatches(result.error);
  });

  it("does not retain unverified matches when cancelled during final snapshot verification after a rule snapshot changed", async () => {
    const { command, sample, rule } = await fixture("mutate-rule");
    const controller = new AbortController();
    let abortedDuringVerification = false;
    const service = snapshotService(command, "mutate-rule", {
      openSnapshotFile: abortDuringFinalSnapshotVerification(controller, () => {
        abortedDuringVerification = true;
      }),
    });
    const result = await service.inspect(
      { path: sample, rule_paths: [rule] },
      { signal: controller.signal },
    );
    expect(abortedDuringVerification).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toEqual(
      snapshotHash(sample, SAMPLE),
    );
  });

  it("closes staged file handles before removing the snapshot root and retries in order", async () => {
    const { command, sample, rule } = await fixture("match");
    const events: string[] = [];
    let firstRootPath: string | undefined;
    let failedHandleOnce = false;
    let handleCloseAttempts = 0;
    const service = snapshotService(command, "match", {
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
        return withClose(handle, async (target) => {
          handleCloseAttempts += 1;
          if (handleCloseAttempts === 1) {
            events.push("handle-close-fail");
            throw new Error("injected staged handle close failure");
          }
          events.push("handle-close-ok");
          return target.close();
        });
      },
    });
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error.cleanupIncomplete).toBe(true);
    expect(events).toEqual(["handle-close-fail"]);
    expect(firstRootPath).toBeDefined();
    await expect(stat(firstRootPath!)).resolves.toBeDefined();
    await expect(service.close()).resolves.toBeUndefined();
    expect(events).toEqual([
      "handle-close-fail",
      "handle-close-ok",
      "root-close",
    ]);
    expect(error.cleanupIncomplete).toBe(false);
    await expect(stat(firstRootPath!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("retains completed target file identity when target snapshot handle close fails", async () => {
    const { command, sample, rule } = await fixture("match");
    let failedCloseOnce = false;
    let closeAttempts = 0;
    const service = snapshotService(command, "match", {
      openSnapshotFile: async (path) => {
        const handle = await open(path, "wx", 0o600);
        if (failedCloseOnce || !path.endsWith("target.bin")) return handle;
        failedCloseOnce = true;
        return withClose(handle, async (target) => {
          closeAttempts += 1;
          if (closeAttempts === 1)
            throw new Error("injected target handle close failure");
          return target.close();
        });
      },
    });
    const error = await refusal(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(error.cleanupIncomplete).toBe(true);
    expect(error.partialObservation).toEqual(snapshotHash(sample, SAMPLE));
    await expect(service.close()).resolves.toBeUndefined();
    expect(closeAttempts).toBe(2);
    expect(error.cleanupIncomplete).toBe(false);
  });

  it("retains completed target file identity when cancelled during target snapshot handle close", async () => {
    const { command, sample, rule } = await fixture("match");
    const controller = new AbortController();
    const service = snapshotService(command, "match", {
      openSnapshotFile: async (path) => {
        const handle = await open(path, "wx", 0o600);
        if (!path.endsWith("target.bin")) return handle;
        return withClose(handle, async (target) => {
          controller.abort("cancelled during target handle close");
          return target.close();
        });
      },
    });
    const error = await refusal(
      service.inspect(
        { path: sample, rule_paths: [rule] },
        { signal: controller.signal },
      ),
    );
    expect(error._tag).toBe("AnalysisCancelledError");
    expect(error.cleanupIncomplete).toBe(false);
    expect(error.partialObservation).toEqual(snapshotHash(sample, SAMPLE));
  });

  it("retains completed rule identity when rule source handle close fails", async () => {
    const { root, command, sample, rule } = await fixture("match");
    const secondText = "rule Second { condition: true }\n";
    const second = join(root, "second.yar");
    await writeFile(second, secondText);
    const secondStat = await stat(second, { bigint: true });
    let closeAttempts = 0;
    const closeSpy = interceptFileCloses(async ({ owner, close }) => {
      if (owner.handle.fd >= 0) {
        const current = await owner.handle.stat({ bigint: true });
        if (current.dev === secondStat.dev && current.ino === secondStat.ino) {
          closeAttempts += 1;
          if (closeAttempts === 1)
            throw new Error("injected rule source handle close failure");
        }
      }
      return close();
    });
    const service = stubService(command, {
      ...process.env,
      YARA_STUB_MODE: "match",
    });
    try {
      const error = await refusal(
        service.inspect({
          path: sample,
          rule_paths: [rule, second],
        }),
      );
      expect(error.cleanupIncomplete).toBe(true);
      const expectedSecondObservation = snapshotHash(second, secondText);
      const expectedFirstRuleObservation = {
        argument: "rule_paths[0]",
        observation: snapshotHash(rule, RULE),
      };
      expect(error.partialObservation).toEqual(expectedSecondObservation);
      expect(error.argumentObservations).toEqual([
        expectedFirstRuleObservation,
      ]);
      expect(projectAnalysisError(error)).toMatchObject({
        details: {
          partial_observation: expectedSecondObservation,
          argument_observations: [expectedFirstRuleObservation],
        },
      });
      await expect(service.close()).resolves.toBeUndefined();
      expect(closeAttempts).toBe(2);
      expect(error.cleanupIncomplete).toBe(false);
    } finally {
      closeSpy.mockRestore();
      await service.close();
    }
  });

  it("retains completed target identity when target source handle close fails", async () => {
    const { command, sample, rule } = await fixture("match");
    const sampleStat = await stat(sample, { bigint: true });
    let closeAttempts = 0;
    const closeSpy = interceptFileCloses(async ({ owner, close }) => {
      if (owner.handle.fd >= 0) {
        const current = await owner.handle.stat({ bigint: true });
        if (current.dev === sampleStat.dev && current.ino === sampleStat.ino) {
          closeAttempts += 1;
          if (closeAttempts === 1)
            throw new Error("injected target source handle close failure");
        }
      }
      return close();
    });
    const service = stubService(command, {
      ...process.env,
      YARA_STUB_MODE: "match",
    });
    try {
      const error = await refusal(
        service.inspect({ path: sample, rule_paths: [rule] }),
      );
      expect(error.cleanupIncomplete).toBe(true);
      const expectedTargetObservation = snapshotHash(sample, SAMPLE);
      const expectedRuleObservation = {
        argument: "rule_paths[0]",
        observation: snapshotHash(rule, RULE),
      };
      expect(error.partialObservation).toEqual(expectedTargetObservation);
      expect(error.argumentObservations).toEqual([expectedRuleObservation]);
      expect(projectAnalysisError(error)).toMatchObject({
        details: {
          partial_observation: expectedTargetObservation,
          argument_observations: [expectedRuleObservation],
        },
      });
      await expect(service.close()).resolves.toBeUndefined();
      expect(closeAttempts).toBe(2);
      expect(error.cleanupIncomplete).toBe(false);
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
        const error = await refusal(
          service.inspect({ path: sample, rule_paths: [rule] }),
        );
        expect(createRuntime).not.toHaveBeenCalled();
        expect(error.partialObservation).toBeUndefined();
        expect(error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(error.message).toContain(reason);
        expect(error.userMessage).toContain("REA_YARA_COMMAND");
        expect(error.userMessage).toContain("brew install yara-x");
      } finally {
        createRuntime.mockRestore();
      }
    },
  );

  it("searches Node's default /usr/bin:/bin for a bare name when PATH is unset", async () => {
    const { sample, rule } = await fixture("match");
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
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [rule, missing],
      }),
    );
    await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
    expect(error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [expect.objectContaining({ path: ["rule_paths", 1] })],
    });
    expect(error.partialObservation).toBeUndefined();
    const expectedRuleObservation = {
      argument: "rule_paths[0]",
      observation: snapshotHash(rule, RULE),
    };
    expect(error.argumentObservations).toEqual([expectedRuleObservation]);
    expect(projectAnalysisError(error)).toMatchObject({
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
    const error = await refusal(
      service.inspect({
        path: missingTarget,
        rule_paths: [rule, second],
      }),
    );
    await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
    expect(error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [expect.objectContaining({ path: ["path"] })],
    });
    expect(error.partialObservation).toBeUndefined();
    const expectedRuleObservations = [
      {
        argument: "rule_paths[0]",
        observation: snapshotHash(rule, RULE),
      },
      {
        argument: "rule_paths[1]",
        observation: snapshotHash(second, secondText),
      },
    ];
    expect(error.argumentObservations).toEqual(expectedRuleObservations);
    expect(projectAnalysisError(error)).toMatchObject({
      details: {
        argument_observations: expectedRuleObservations,
      },
    });
  });

  it.each(["rule", "sample"] as const)(
    "keeps a %s file above 64 GiB out of parameter recovery",
    async (input) => {
      const { sample, rule, service, args } = await fixture("match");
      const path = input === "rule" ? rule : sample;
      const maximum = 64 * 1024 ** 3;
      await truncate(path, maximum + 1);
      const failed = await refusal(
        service.inspect({ path: sample, rule_paths: [rule] }),
      );
      const projected = projectAnalysisError(failed);
      expect(projected.details).not.toHaveProperty("limit");
      expect(projected).toMatchObject({
        code: "resource_constraint",
        message: expect.stringContaining(path),
        details: {
          resource: "file-size",
          reported_limits: {
            boundary: "max_file_bytes",
            maximum: 2 * 1024 ** 3,
            required: String(maximum + 1),
          },
          refusal: { kind: "fixed_ceiling", limit: maximum, unit: "bytes" },
        },
      });
      await expect(readFile(args)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("refuses a scanned file larger than max_file_bytes with required_value", async () => {
    const { sample, rule, service } = await fixture("match");
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [rule],
        max_file_bytes: 8,
      }),
    );
    expect(error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: expect.objectContaining({
        parameter: "max_file_bytes",
        effective_value: 8,
        required_value: Buffer.byteLength(RULE),
      }),
    });
    const target = join(dirname(sample), "large.bin");
    await writeFile(target, Buffer.alloc(Buffer.byteLength(RULE) + 17));
    expect(
      await refusal(
        service.inspect({
          path: target,
          rule_paths: [rule],
          max_file_bytes: Buffer.byteLength(RULE),
        }),
      ),
    ).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: {
        parameter: "max_file_bytes",
        effective_value: Buffer.byteLength(RULE),
        required_value: Buffer.byteLength(RULE) + 17,
      },
    });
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
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: [rule, second],
      }),
    );
    const expectedObservation = snapshotHash(sample, SAMPLE);
    expect(error).toMatchObject({
      _tag: "AnalysisArtifactChangedError",
      path: second,
      partialObservation: expectedObservation,
    });
    expect(projectAnalysisError(error)).toMatchObject({
      code: "artifact_changed",
      details: {
        path: second,
        partial_observation: expectedObservation,
      },
    });
  });

  it("refuses paths containing line breaks", async () => {
    const { root, rule, service } = await fixture("match");
    const error = await refusal(
      service.inspect({
        path: join(root, "two\nlines.bin"),
        rule_paths: [rule],
      }),
    );
    expect(error).toMatchObject({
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
    await scan(service.inspect({ path: sample, rule_paths: [rule] }));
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

const yaraXFixture = async (
  recording: YaraXRecording,
  rules: readonly (keyof typeof YARA_X_RECORDED_RULES)[],
) => {
  const root = await createTestTempDirectory("rea-yara-x-provider-");
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ type: "module" }),
  );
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
    const { evidence, report } = await scan(
      service.inspect({
        path: sample,
        rule_paths: rulePaths,
      }),
    );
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
    expect(evidence.provider).toEqual({
      id: "yara.command",
      name: "YARA-X yr command",
      version: null,
    });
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
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: rulePaths,
      }),
    );
    expect(error._tag).toBe("ProviderAdapterError");
    expect(error.diagnostics).toMatchObject({
      exit_code: 0,
      reported_errors: [expect.stringContaining(`scanning "${sample}"`)],
      scan_errors: [
        `can not open \`${sample}\`: Permission denied (os error 13)`,
      ],
    });
    expect(
      (error.partialObservation as { matches?: unknown } | undefined)?.matches,
    ).toBeUndefined();
  });

  it("maps yr compile errors to the selected rule files", async () => {
    const { sample, rulePaths, service } = await yaraXFixture(
      YARA_X_RECORDINGS.two,
      ["syntax", "undefined"],
    );
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: rulePaths,
      }),
    );
    expect(error).toMatchObject({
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
    expect(error.userMessage).toMatch(/^yr could not compile/u);
    expect(error.diagnostics).toMatchObject({
      compile_errors: [{ kind: "syntax" }, { kind: "undefined" }],
    });
  });

  it("refuses output that is not yr's record form", async () => {
    const { sample, rulePaths, service } = await yaraXFixture(
      { ...YARA_X_RECORDINGS.matches, stdout: "Hello /snapshot/matches.bin\n" },
      ["matches"],
    );
    const error = await refusal(
      service.inspect({
        path: sample,
        rule_paths: rulePaths,
      }),
    );
    expect(error._tag).toBe("AnalysisOutputError");
    expect(error.message).toContain(
      "yr stdout record 1 is not a documented match record: stdout is not a sequence of JSON records.",
    );
  });

  it("refuses an include only YARA-X acts on before yr starts", async () => {
    const source = 'rule A { condition: true }\ninclude"other.yar"\n';
    const yaraX = await yaraXFixture(YARA_X_RECORDINGS.matches, []);
    const rule = join(yaraX.root, "glued.yar");
    await writeFile(rule, source);
    const error = await refusal(
      yaraX.service.inspect({
        path: yaraX.sample,
        rule_paths: [rule],
      }),
    );
    expect(error.diagnostics).toMatchObject({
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
      const { evidence } = await scan(
        service.inspect({ path: sample, rule_paths: [rule] }),
      );
      expect(
        yaraMatchesSchema.parse(evidence.normalized_result).implementation,
      ).toBe(implementation);
      expect(evidence.provider.name).toBe(name);
      await service.close();
    },
  );

  it("runs REA_YARA_COMMAND named yr as YARA-X, ahead of yara on PATH", async () => {
    const { bin, sample, rule } = await commandDirectory(["yara", "yr"]);
    const service = createYaraMatchesService({
      PATH: bin,
      REA_YARA_COMMAND: join(bin, "yr"),
    });
    const { evidence } = await scan(
      service.inspect({ path: sample, rule_paths: [rule] }),
    );
    expect(
      yaraMatchesSchema.parse(evidence.normalized_result).implementation,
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
