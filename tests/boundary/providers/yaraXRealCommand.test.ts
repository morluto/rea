import { execFileSync } from "node:child_process";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";

import { YaraMatchesService } from "../../../src/application/yara/YaraMatchesService.js";
import { createYaraMatchesService } from "../../../src/composition/yara.js";
import { ok } from "../../../src/domain/result.js";
import { yaraMatchesSchema } from "../../../src/domain/yara/yaraMatches.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import {
  YaraMatchesProvider,
  type YaraLauncher,
} from "../../../src/yara/YaraMatchesProvider.js";
import { createYaraIncludeScanner } from "../../../src/yara/YaraRuleIncludes.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  YARA_INCLUDE_LEXER_CASES,
  YARA_X_INCLUDE_LEXER_CASES,
  YARA_X_OPENED_FOR_YARA_CASES,
} from "../../fixtures/yara/includeLexerCases.js";
import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";

const findYr = (): string | undefined => {
  if (process.platform === "win32") return undefined;
  try {
    const path = execFileSync("which", ["yr"], { encoding: "utf8" }).trim();
    return path === "" ? undefined : path;
  } catch {
    return undefined;
  }
};

const yr = findYr();

const findYara = (): string | undefined => {
  if (process.platform === "win32") return undefined;
  try {
    const path = execFileSync("which", ["yara"], { encoding: "utf8" }).trim();
    return path === "" ? undefined : path;
  } catch {
    return undefined;
  }
};

/** The installed yr, or a named skip: these cases need the real YARA-X. */
const requireYr = (context: Pick<TestContext, "skip">): string => {
  if (yr === undefined)
    context.skip(
      "YARA-X is not installed: no yr on PATH, so the real-provider YARA-X cases did not run.",
    );
  return yr!;
};

const RULES = String.raw`rule Hello : tagA tagB
{
  meta:
    author = "A \"q\" \\ b"
    score = 42
    ratio = 0.5
    ok = true
  strings:
    $t = "hello"
    $h = { 4D 5A 90 00 }
    $x = "secret" xor(2)
  condition:
    any of them
}
rule NotMatched { strings: $a = "zzzz" condition: $a }
`;

const SAMPLE = Buffer.concat([
  Buffer.from("MZ\x90\x00hello hello\n", "latin1"),
  Buffer.from([..."secret"].map((char) => char.charCodeAt(0) ^ 2)),
]);

const sampleFile = async () => {
  const root = await createTestTempDirectory("rea-yara-x-real-");
  const sample = join(root, "sample [x].bin");
  await writeFile(sample, SAMPLE);
  const rule = join(root, "rules.yar");
  await writeFile(rule, RULES);
  return { root, sample, rule };
};

const realService = (command: string, launcher?: YaraLauncher) =>
  new YaraMatchesService(
    new YaraMatchesProvider({
      environment: process.env,
      selectCommand: () => ok(command),
      ...(launcher === undefined ? {} : { launcher }),
    }),
    process.env,
  );

it("reads the matches the installed yr reports", async (context) => {
  const command = requireYr(context);
  const { sample, rule } = await sampleFile();
  const service = createYaraMatchesService({
    ...process.env,
    REA_YARA_COMMAND: command,
  });
  const result = await service.inspect({ path: sample, rule_paths: [rule] });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) return;
  expect(result.value.provider).toEqual({
    id: "yara.command",
    name: "YARA-X yr command",
    version: null,
  });
  const report = yaraMatchesSchema.parse(result.value.normalized_result);
  expect(report.implementation).toBe("yara-x");
  expect(report.matches).toEqual([
    {
      rule: "Hello",
      tags: ["tagA", "tagB"],
      meta: [
        { identifier: "author", type: "string", value: 'A "q" \\ b' },
        { identifier: "score", type: "integer", value: 42 },
        { identifier: "ratio", type: "float", value: 0.5 },
        { identifier: "ok", type: "boolean", value: true },
      ],
      string_match_count: 4,
      strings: [
        { identifier: "$t", file_offset: 4, length: 5, data: "hello" },
        { identifier: "$t", file_offset: 10, length: 5, data: "hello" },
        {
          identifier: "$h",
          file_offset: 0,
          length: 4,
          data: "MZ\\x90\\x00",
        },
        { identifier: "$x", file_offset: 16, length: 6, data: "qgapgv" },
      ],
    },
  ]);
  await service.close();
});

it("reports the full length of a match yr shortens, and counts unlisted matches", async (context) => {
  const command = requireYr(context);
  const root = await createTestTempDirectory("rea-yara-x-real-long-");
  const sample = join(root, "long.bin");
  await writeFile(sample, `${"A".repeat(600)}.${"C".repeat(10)}`);
  const rule = join(root, "long.yar");
  await writeFile(
    rule,
    'rule Long { strings: $l = /A{600}/ $c = "C" condition: any of them }\n',
  );
  const result = await realService(command).inspect({
    path: sample,
    rule_paths: [rule],
    max_matches: 3,
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) return;
  const report = yaraMatchesSchema.parse(result.value.normalized_result);
  expect(report.coverage).toEqual({
    status: "partial",
    matched_rules: 1,
    string_matches: 11,
    listed_string_matches: 3,
  });
  expect(report.matches[0]!.strings[0]).toEqual({
    identifier: "$l",
    file_offset: 0,
    length: 600,
    data: `${"A".repeat(512)} ... 88 more bytes`,
  });
});

it("returns the installed yr's compile error as an input error", async (context) => {
  const command = requireYr(context);
  const { root, sample } = await sampleFile();
  const bad = join(root, "bad.yar");
  await writeFile(bad, "rule Bad { condition: nope }\n");
  const result = await realService(command).inspect({
    path: sample,
    rule_paths: [bad],
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    _tag: "AnalysisInputError",
    issues: [
      {
        path: ["rule_paths", 0],
        message: `${bad}(1): unknown identifier \`nope\`: this identifier has not been declared`,
      },
    ],
    diagnostics: {
      compile_errors: [
        expect.objectContaining({ kind: "undefined", source: bad, line: 1 }),
      ],
    },
  });
});

it("compiles a rule file whose path contains a colon", async (context) => {
  const command = requireYr(context);
  const { root, sample } = await sampleFile();
  const directory = join(root, "rea-yara-ns:rea-yara-split");
  await mkdir(directory);
  const rule = join(directory, "rule.yar");
  await writeFile(
    rule,
    'rule ColonRule { strings: $t = "hello" condition: $t }\n',
  );
  const result = await realService(command).inspect({
    path: sample,
    rule_paths: [rule],
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) return;
  const report = yaraMatchesSchema.parse(result.value.normalized_result);
  expect(report.matches.map(({ rule: name }) => name)).toEqual(["ColonRule"]);
});

it("fails a scan the installed yr could not complete although it exits 0", async (context) => {
  const command = requireYr(context);
  if (userInfo().uid === 0)
    context.skip(
      "Running as root, so removing read permission denies nothing.",
    );
  const { sample, rule } = await sampleFile();
  // The target snapshot becomes unreadable between hashing and launch.
  const launcher: YaraLauncher = async (spawn) => {
    await chmod(spawn.arguments.at(-1)!, 0o000);
    return spawnOwnedProviderProcess(spawn);
  };
  const result = await realService(command, launcher).inspect({
    path: sample,
    rule_paths: [rule],
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error._tag).toBe("ProviderAdapterError");
  expect(result.error.diagnostics).toMatchObject({
    exit_code: 0,
    reported_errors: [expect.stringContaining(`error: scanning "${sample}"`)],
  });
});

it("selects yr from PATH when no yara is installed", async (context) => {
  const command = requireYr(context);
  const { root, sample, rule } = await sampleFile();
  const bin = join(root, "bin");
  await mkdir(bin);
  await symlink(command, join(bin, "yr"));
  const service = createYaraMatchesService({ PATH: bin });
  const result = await service.inspect({ path: sample, rule_paths: [rule] });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) return;
  expect(
    yaraMatchesSchema.parse(result.value.normalized_result).implementation,
  ).toBe("yara-x");
  await service.close();
});

/**
 * The include paths the installed yr tries to open for `text`, run under the
 * test's process registry so a hung yr is stopped at the test deadline. Only
 * a clean exit or yr's compile-failure exit counts as an observation; a
 * signal, another exit code, or a failure without yr's error summary throws,
 * so a broken run cannot read as "opened nothing".
 */
const yrOpens = async (
  processes: TestProcesses,
  command: string,
  text: string,
): Promise<{ readonly opened: string[]; readonly compiles: boolean }> => {
  const root = await createTestTempDirectory("rea-yara-x-include-lexer-");
  const rule = join(root, "rule.yar");
  const sample = join(root, "sample.bin");
  await writeFile(rule, text);
  await writeFile(sample, "sample");
  const run = await processes.run(command, ["scan", rule, sample], {
    cwd: root,
  });
  if (run.signal === null && run.exitCode === 0)
    return { opened: [], compiles: true };
  if (
    run.signal !== null ||
    run.exitCode !== 1 ||
    !/^error: \d+ error\(s\) found$/mu.test(run.stderr)
  )
    throw new Error(
      `yr scan did not finish as a clean scan or a compile failure: ${JSON.stringify(run)}`,
    );
  return {
    opened: [
      ...run.stderr.matchAll(
        /`([^`]+)` not found in any of the include directories/gu,
      ),
    ].map((match) => match[1]!),
    compiles: false,
  };
};

// The YARA-X include scanner against the installed yr: no included file
// exists, so yr reports each include it acts on as missing. yr's observations
// must match those recorded from yr 1.25.0, so a changed message or a run that
// opened nothing cannot pass as agreement.
processTest.for([
  ...YARA_X_INCLUDE_LEXER_CASES,
  ...YARA_INCLUDE_LEXER_CASES.map(({ name, text }) => ({
    name: `yara 4.x case ${name}`,
    text,
    opened: YARA_X_OPENED_FOR_YARA_CASES[name]!,
    compiles: false,
  })),
])(
  "the YARA-X include scanner reports every include the installed yr opens: $name",
  async (
    { text, opened: recordedOpened, compiles: recordedCompiles },
    { processes, skip },
  ) => {
    const command = requireYr({ skip });
    const { opened, compiles } = await yrOpens(processes, command, text);
    expect({ opened, compiles }).toEqual({
      opened: [...recordedOpened],
      compiles: recordedCompiles,
    });
    const scanner = createYaraIncludeScanner("yara-x");
    scanner.push(Buffer.from(text, "utf8"));
    const scan = scanner.finish();
    expect(scan.directives.map(({ path }) => path)).toEqual(
      expect.arrayContaining(opened),
    );
    if (compiles) expect(scan.total).toBe(0);
  },
);

/** Rules exercising every fact both implementations report. */
const PARITY_RULES = [
  String.raw`import "hash"
rule Meta : alpha beta_2 {
  meta:
    s = "plain"
    q = "quote \" back \\ tab \t nl \n hex \x01\xff"
    u = "h\xc3\xa9llo"
    i = 42
    n = -7
    big = 9007199254740993
    t = true
    f = false
  strings:
    $a = "hello"
    $b = "HeLLo" nocase
    $w = "wide" wide
    $wa = "both" wide ascii
    $fw = "word" fullword
    $h = { 4D 5A ?? 00 [1-3] 50 45 }
    $r = /wor[a-z]d/
    $x = "secret" xor(1-5)
    $b64 = "base64me" base64
    $ = "anon1"
    $ = "anon2"
  condition:
    any of them
}
private rule Hidden { strings: $p = "hello" condition: $p }
rule UsesHidden : t { condition: Hidden }
global rule Glob { condition: filesize > 0 }
rule NoStrings { condition: hash.md5(0, 2) != "" }
rule NotMatching { strings: $z = "zzzzzz" condition: $z }
rule Many { strings: $c = "C" condition: #c > 3 }
rule Long { strings: $l = /A{600}/ $e = /B{512}/ condition: any of them }
rule Bin { strings: $bin = { 00 01 02 7F 80 FF 0A 0D 09 5C 22 27 } condition: $bin }
rule AtOffset { strings: $o = "ENDMARK" condition: $o at (filesize - 7) }
`,
  String.raw`rule CrossFile { condition: UsesHidden and Meta }
rule OtherTagged : zeta { meta: score = 100 strings: $m = "MZ" condition: $m at 0 }
`,
];

const PARITY_SAMPLE = Buffer.concat([
  Buffer.from("MZ\x90\x00\x01PE hello HELLO world ", "latin1"),
  Buffer.from("wide", "utf16le"),
  Buffer.from(" "),
  Buffer.from("both", "utf16le"),
  Buffer.from(" both  word wordy "),
  Buffer.from([..."secret"].map((char) => char.charCodeAt(0) ^ 3)),
  Buffer.from(
    ` ${Buffer.from("xxbase64mexx").toString("base64")} anon1 anon2 `,
  ),
  Buffer.from(`${"C".repeat(7)} ${"A".repeat(600)} ${"B".repeat(512)} `),
  Buffer.from([0, 1, 2, 0x7f, 0x80, 0xff, 0x0a, 0x0d, 0x09, 0x5c, 0x22, 0x27]),
  Buffer.from(` ${"hello".repeat(3)}ENDMARK`),
]);

// The same rules and file through REA with each installed implementation.
// Every fact agrees except the documented differences: yara 4.x reports a
// match longer than 512 bytes as 512 long, and prints hex patterns as spaced
// hex where yr escapes them.
it("reports the facts the installed yara reports for the same rules and file", async (context) => {
  const command = requireYr(context);
  const classic = findYara();
  if (classic === undefined)
    context.skip(
      "YARA 4.x is not installed: no yara on PATH, so the yara-to-yr comparison did not run.",
    );
  const root = await createTestTempDirectory("rea-yara-x-parity-");
  const sample = join(root, "sample.bin");
  await writeFile(sample, PARITY_SAMPLE);
  const rulePaths: string[] = [];
  for (const [index, text] of PARITY_RULES.entries()) {
    const path = join(root, `rules-${String(index)}.yar`);
    await writeFile(path, text);
    rulePaths.push(path);
  }
  const scan = async (selected: string) => {
    const result = await realService(selected).inspect({
      path: sample,
      rule_paths: rulePaths,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error("scan failed");
    return yaraMatchesSchema.parse(result.value.normalized_result);
  };
  const [fromYara, fromYr] = [await scan(classic!), await scan(command)];
  expect([fromYara.implementation, fromYr.implementation]).toEqual([
    "yara",
    "yara-x",
  ]);
  expect(fromYr.coverage).toEqual(fromYara.coverage);
  expect(
    fromYr.matches.map(({ rule, tags, meta, string_match_count }) => ({
      rule,
      tags,
      meta,
      string_match_count,
    })),
  ).toEqual(
    fromYara.matches.map(({ rule, tags, meta, string_match_count }) => ({
      rule,
      tags,
      meta,
      string_match_count,
    })),
  );
  expect(fromYr.matches.map(({ rule }) => rule)).toEqual([
    "Meta",
    "UsesHidden",
    "Glob",
    "NoStrings",
    "Many",
    "Long",
    "Bin",
    "AtOffset",
    "CrossFile",
    "OtherTagged",
  ]);
  const HEX_PATTERNS = new Set(["$h", "$bin"]);
  for (const [ruleIndex, yaraRule] of fromYara.matches.entries()) {
    const yrRule = fromYr.matches[ruleIndex]!;
    expect(yrRule.strings).toHaveLength(yaraRule.strings.length);
    for (const [index, yaraString] of yaraRule.strings.entries()) {
      const yrString = yrRule.strings[index]!;
      const exact = PARITY_SAMPLE.subarray(yrString.file_offset);
      expect(yrString.identifier).toBe(yaraString.identifier);
      expect(yrString.file_offset).toBe(yaraString.file_offset);
      expect(yaraString.length).toBe(Math.min(yrString.length, 512));
      if (yrString.identifier === "$l") {
        expect(yrString.length).toBe(600);
        expect(exact.subarray(0, 601).toString("latin1")).toBe(
          `${"A".repeat(600)} `,
        );
      }
      if (!HEX_PATTERNS.has(yrString.identifier) && yrString.length <= 512)
        expect(yrString.data).toBe(yaraString.data);
    }
  }
  expect(
    fromYr.matches
      .find(({ rule }) => rule === "Meta")!
      .strings.find(({ identifier }) => identifier === "$h"),
  ).toMatchObject({ length: 7, data: "MZ\\x90\\x00\\x01PE" });
  expect(
    fromYara.matches
      .find(({ rule }) => rule === "Meta")!
      .strings.find(({ identifier }) => identifier === "$h"),
  ).toMatchObject({ length: 7, data: "4D 5A 90 00 01 50 45" });
});

// yr recovers from a syntax error and still opens includes after it, where
// the scanner, which follows only rule files that compile, may lose its
// place. Such a file still fails as a compile error with no matches.
it("never reports matches for a rule file the include scanner cannot follow", async (context) => {
  const command = requireYr(context);
  const { root, sample } = await sampleFile();
  const included = join(root, "included.yar");
  await writeFile(
    included,
    'rule FromInclude { strings: $t = "hello" condition: $t }\n',
  );
  const rule = join(root, "malformed.yar");
  const text = `rule A { meta: d = """x "" y""" condition: true }\ninclude ${JSON.stringify(included)}\n`;
  await writeFile(rule, text);
  const scanner = createYaraIncludeScanner("yara-x");
  scanner.push(Buffer.from(text, "utf8"));
  expect(scanner.finish().total).toBe(0);
  const result = await realService(command).inspect({
    path: sample,
    rule_paths: [rule],
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error._tag).toBe("AnalysisInputError");
  expect(result.error.partialObservation).not.toHaveProperty("matches");
  expect(result.error.diagnostics).toMatchObject({
    compile_errors: [expect.objectContaining({ kind: "syntax", line: 1 })],
  });
});
