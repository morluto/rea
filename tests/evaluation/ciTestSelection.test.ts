import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { SELECTION_TEST_FIXTURES } from "../../scripts/ci/scopes.mjs";
import { MODULE_TEST_OWNERS } from "../../scripts/ci/test-owners.mjs";
import { parseTestSelection, testShards } from "../../scripts/ci/test-plan.mjs";
import { planTestSelection } from "../../scripts/ci/test-selection.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const execute = promisify(execFile);
const group = fileURLToPath(
  new URL("../../scripts/ci/test-group.mjs", import.meta.url),
);

const exactRunner = fileURLToPath(
  new URL("../../scripts/run-exact-tests.mjs", import.meta.url),
);

const selectedPlan = (shards: number, ...files: string[]) =>
  JSON.stringify({
    version: 3,
    mode: "selected",
    reason: "Explicitly selected test files",
    files,
    shards,
  });

const selectedEnvironment = (shards: number, ...files: string[]) => ({
  ...process.env,
  CI_TEST_SELECTION: selectedPlan(shards, ...files),
});

const plan = (files: readonly string[], sources: Record<string, string>) =>
  planTestSelection({
    files,
    event: "pull_request",
    tier: "fast",
    code: true,
    packageChecks: false,
    snapshot: {
      list: () => Object.keys(sources),
      read: (paths) =>
        new Map(paths.map((path) => [path, sources[path] ?? ""])),
    },
  });

const expectFullPlan = (result: ReturnType<typeof plan>, reason: string) =>
  expect(result).toMatchObject({ mode: "full", reason });

const selectedFiles = (result: ReturnType<typeof plan>) =>
  (result.mode === "selected" ? result.files : []).toSorted();

it("follows test and verifier imports and directory scans, not production importers", () => {
  const sources = {
    "src/domain/Value.ts": "",
    "src/application/UsesValue.ts": 'import "../domain/Value.js";',
    "src/application/UsesValue.test.ts": 'import "./UsesValue.js";',
    "src/domain/Value.test.ts": 'import { value } from "./Value.js";',
    "src/domain/Registry.test.ts": "readdirSync(here);",
    "src/domain/Unrelated.test.ts": 'import "./Unrelated.js";',
    "tests/boundary/filesystem/verifier.test.ts":
      'const m = await import("../../../scripts/verify-thing.mjs");',
  };
  expect(selectedFiles(plan(["src/domain/Value.ts"], sources))).toEqual([
    "src/domain/Registry.test.ts",
    "src/domain/Value.test.ts",
  ]);
  expect(selectedFiles(plan(["scripts/verify-thing.mjs"], sources))).toEqual([
    "tests/boundary/filesystem/verifier.test.ts",
  ]);
});

it("traces TypeScript verifiers and their imports through JavaScript specifiers", () => {
  const verifier = "scripts/verify/named-guard.mts";
  const shared = "scripts/verify/shared.mjs";
  const direct = "tests/evaluation/direct.test.ts";
  const consumer = "tests/evaluation/typed.test.ts";
  const sources = {
    [verifier]: 'import "./shared.mjs";',
    [shared]: "",
    [direct]: 'import "../../scripts/verify/shared.mjs";',
    [consumer]: 'import "../../scripts/verify/named-guard.mjs";',
    "tests/evaluation/unrelated.test.ts": "",
  };

  expect(selectedFiles(plan([verifier], sources))).toEqual([consumer]);
  expect(selectedFiles(plan([shared], sources))).toEqual([direct, consumer]);
  expectFullPlan(
    plan([verifier, direct], { ...sources, [consumer]: "" }),
    `Input is not traced to tests: ${verifier}`,
  );
  expectFullPlan(
    plan([verifier], { [consumer]: sources[consumer] }),
    `Input is not traced to tests: ${verifier}`,
  );
});

it("keeps the full suite for shared script libraries used by TypeScript verifiers", () => {
  const library = "scripts/lib/shared.mjs";
  const verifier = "scripts/verify-example.mts";
  expectFullPlan(
    plan([library], {
      [library]: "",
      [verifier]: 'import "./lib/shared.mjs";',
      "tests/evaluation/direct.test.ts":
        'import "../../scripts/lib/shared.mjs";',
    }),
    `Script consumer is not traced: ${verifier} uses ${library}`,
  );
});

it("selects tests that mock a changed module with vi.doMock", () => {
  const mocked = "src/windows/WindowsNativeLoader.ts";
  const direct = "src/windows/WindowsNativeLoader.test.ts";
  const consumer = "tests/boundary/providers/CutterBridgeClient.test.ts";
  const formatted = "tests/boundary/providers/FormattedMock.test.ts";
  const synchronous = "tests/boundary/providers/LegacyMock.test.ts";
  const ignored = "tests/boundary/providers/MockTextOnly.test.ts";
  const sources = {
    [mocked]: "",
    "src/cutter/CutterBridgeClient.ts": "",
    [direct]: 'import "./WindowsNativeLoader.js";\n',
    [formatted]:
      'vi /* fixture */ . doMock (\n  "../../../src/windows/WindowsNativeLoader.js", () => ({}));',
    [synchronous]:
      'vi.mock("../../../src/windows/WindowsNativeLoader.js", () => ({}));',
    [ignored]: '// vi.doMock("../../../src/windows/WindowsNativeLoader.js");',
    [consumer]: [
      'vi.doMock("../../../src/windows/WindowsNativeLoader.js", () => ({}));',
      'import "../../../src/cutter/CutterBridgeClient.js";',
      "",
    ].join("\n"),
  };
  const result = plan([mocked], sources);
  expect(result.mode).toBe("selected");
  expect(selectedFiles(result)).toEqual([
    direct,
    consumer,
    formatted,
    synchronous,
  ]);
});

it("follows Vitest imports through local names in tests and helpers", () => {
  const changed = "src/domain/Value.ts";
  const direct = "src/domain/Value.test.ts";
  const consumer = "tests/evaluation/Consumer.test.ts";
  const alias = "tests/evaluation/Alias.test.ts";
  const longName = "tests/evaluation/LongName.test.ts";
  const load = 'tools.importActual<Value>("../../src/domain/Value.js")';
  const result = plan([changed], {
    [changed]: "export const value = 42;",
    [direct]: 'import "./Value.js";',
    [alias]: `import { expect, vi /* renamed */ as tools } from "vitest"; await ${load};`,
    [longName]:
      'import { vitest } from "vitest"; vitest.doMock("../../src/domain/Value.js");',
    [consumer]: 'import "../support/readValue.js";',
    "tests/support/readValue.ts": `import { vitest as tools } from 'vitest'; export const read = () => ${load};`,
    "tests/evaluation/Foreign.test.ts": `import { vi as tools } from "other"; await ${load};`,
    "tests/evaluation/Type.test.ts": `import type { vi as tools } from "vitest"; await ${load};`,
    "tests/evaluation/Unrelated.test.ts": `import { type vi as tools, expect } from "vitest"; await ${load};`,
    "tests/evaluation/Comment.test.ts": `/* import { vi as tools } from "vitest"; */ await ${load};`,
  });
  expect(selectedFiles(result)).toEqual([direct, alias, consumer, longName]);
});

it("keeps optional Vitest calls alongside a direct alias consumer", () => {
  const changed = "src/domain/Value.ts";
  const calls = [
    "sandbox.importActual",
    "sandbox?.importActual",
    "sandbox.importActual?.",
    "sandbox?.importActual?.<Value>",
    "vi.importActual?.",
  ];
  const consumers = calls.map((_, i) => `tests/evaluation/Case${i}.test.ts`);
  const result = plan([changed], {
    [changed]: "export const value = 42;",
    ...Object.fromEntries(
      calls.map((call, i) => [
        consumers[i],
        `import { vi, vitest as sandbox } from "vitest"; await ${call}("../../src/domain/Value.js");`,
      ]),
    ),
    "tests/evaluation/Other.test.ts": "export {};",
  });
  expect(selectedFiles(result)).toEqual(consumers);
});

it.each([
  "service.vi?.mock",
  'import { vi } from "other"; vi.mock?.',
  'import { vi } from "vitest"; const stub = (vi) => vi.mock?.',
])("does not trace an optional call through an unproven vi: %s", (call) => {
  const changed = "tests/fixtures/card.json";
  const result = plan([changed], {
    [changed]: "{}",
    "tests/evaluation/Use.test.ts": `${call}("../fixtures/card.json");`,
    "tests/evaluation/Other.test.ts": "export {};",
  });
  expect(result.mode).toBe("full");
});

it.each(["vi", "vitest"])(
  "selects a quoted %s export under its local name",
  (name) => {
    const changed = "src/domain/Value.ts";
    const direct = "src/domain/Value.test.ts";
    const alias = "tests/evaluation/Alias.test.ts";
    expect(
      selectedFiles(
        plan([changed], {
          [changed]: "export const value = 42;",
          [direct]: 'import "./Value.js";',
          [alias]: `import { "${name}" as sandbox } from "vitest"; await sandbox.importActual("../../src/domain/Value.js");`,
        }),
      ),
    ).toEqual([direct, alias]);
  },
);

it.each([
  "service.tools",
  "service?.tools",
  "(tools: typeof service.tools) => tools",
  "function run(tools) { return tools",
])(
  "keeps the full fallback with an unproven Vitest receiver: %s",
  (receiver) => {
    const changed = "tests/fixtures/card.json";
    const end = receiver.startsWith("function") ? "}" : "";
    const result = plan([changed], {
      [changed]: "{}",
      "tests/evaluation/Use.test.ts": `import { vi as tools } from "vitest"; tools.fn(); ${receiver}.mock("../fixtures/card.json"); ${end}`,
      "tests/evaluation/Unrelated.test.ts": "export {};",
    });
    expect(result.mode).toBe("full");
  },
);

it("does not narrow the run when an imported receiver can be shadowed", () => {
  const changed = "src/domain/Value.ts";
  const result = plan([changed], {
    [changed]: "export const value = 42;",
    "src/domain/Value.test.ts": 'import "./Value.js";',
    "tests/evaluation/Use.test.ts":
      'import { vi as tools } from "vitest"; const stub = (tools) => tools.mock("../../src/domain/Value.js");',
  });
  expect(result.mode).toBe("full");
});

it("follows parenthesized and non-null-asserted Vitest receivers", () => {
  const changed = "src/domain/Value.ts";
  const direct = "src/domain/Value.test.ts";
  const parenthesized = "tests/evaluation/Parenthesized.test.ts";
  const asserted = "tests/evaluation/Asserted.test.ts";
  const nested = "tests/evaluation/Nested.test.ts";
  const directAlias = "tests/evaluation/WrappedVi.test.ts";
  const result = plan([changed], {
    [changed]: "export const value = 42;",
    [direct]: 'import "./Value.js";',
    [parenthesized]:
      'import { vi as sandbox } from "vitest"; await (sandbox).importActual("../../src/domain/Value.js");',
    [asserted]:
      'import { vi as sandbox } from "vitest"; await sandbox!.importActual("../../src/domain/Value.js");',
    [nested]:
      'import { vitest as sandbox } from "vitest"; await ((sandbox!)!).importActual?.<Value>("../../src/domain/Value.js");',
    [directAlias]:
      'import { vi } from "vitest"; await (vi).importActual("../../src/domain/Value.js"); vi!.doMock("../../src/domain/Value.js");',
    "tests/evaluation/Other.test.ts": "export {};",
  });
  expect(result.mode).toBe("selected");
  expect(selectedFiles(result)).toEqual([
    direct,
    asserted,
    nested,
    parenthesized,
    directAlias,
  ]);
});

it.each([
  '(sandbox) => (sandbox).importActual("../../src/domain/Value.js")',
  '(sandbox) => sandbox!.importActual("../../src/domain/Value.js")',
  '((other) + (sandbox)).importActual("../../src/domain/Value.js")',
  'call(sandbox).importActual("../../src/domain/Value.js")',
])(
  "keeps full fallback or rejects non-standalone wrapped receiver: %s",
  (snippet) => {
    const changed = "src/domain/Value.ts";
    const result = plan([changed], {
      [changed]: "export const value = 42;",
      "src/domain/Value.test.ts": 'import "./Value.js";',
      "tests/evaluation/Use.test.ts": snippet.startsWith("(sandbox)")
        ? `import { vi as sandbox } from "vitest"; const stub = ${snippet};`
        : `import { vi as sandbox } from "vitest"; sandbox.importActual("../../src/domain/Value.js"); await ${snippet};`,
    });
    expect(result.mode).toBe("full");
  },
);

it("traces static template literals in Vitest mock imports", () => {
  const changed = "src/domain/Value.ts";
  const direct = "src/domain/Value.test.ts";
  const mocked = "tests/evaluation/TemplateMocked.test.ts";
  const actual = "tests/evaluation/TemplateActual.test.ts";
  const result = plan([changed], {
    [changed]: "",
    [direct]: 'import "./Value.js";',
    [mocked]: "vi.doMock(`../../src/domain/Value.js`, () => ({}));",
    [actual]: "await vi.importActual(`../../src/domain/Value.js`);",
    "tests/evaluation/DynamicTemplate.test.ts":
      "vi.mock(`../../src/domain/${name}.js`, () => ({}));",
  });
  expect(result.mode).toBe("selected");
  expect(selectedFiles(result)).toEqual([direct, actual, mocked]);
});

it("keeps the full plan for concatenated mock templates", () => {
  const fixture = "tests/fixtures/card.json";
  const test = "tests/evaluation/TemplateMocked.test.ts";
  expectFullPlan(
    plan([fixture], {
      [fixture]: "{}",
      [test]: "vi.doMock(`../fixtures/card.json` + suffix, () => ({}));",
    }),
    "Input is not traced to tests: " + fixture,
  );
});

it("keeps the full plan for interpolated fixture paths that match raw template text", () => {
  const fixture = "tests/fixtures/${name}.json";
  const test = "tests/evaluation/TemplateMocked.test.ts";
  const cases = [
    "vi.doMock(`../fixtures/${name}.json`, () => ({}));",
    "readFileSync(`tests/fixtures/${name}.json`);",
  ];
  for (const source of cases)
    expectFullPlan(
      plan([fixture], { [fixture]: "{}", [test]: source }),
      "Input is not traced to tests: " + fixture,
    );
});

it("traces relative Vitest imports through helpers and type arguments", () => {
  const changed = "src/domain/Value.ts";
  const direct = "src/domain/Value.test.ts";
  const actual = "tests/evaluation/Actual.test.ts";
  const mocked = "tests/evaluation/Mocked.test.ts";
  const result = plan([changed], {
    [changed]: "",
    [direct]: 'import "./Value.js";',
    [actual]: 'import "../fixtures/readValue.js";',
    "tests/fixtures/readValue.ts":
      'await vi.importActual<Value>("../../src/domain/Value.js");',
    [mocked]: 'await vi.importMock("../../src/domain/Value.js");',
    "tests/evaluation/Unrelated.test.ts":
      '// vi.importActual("../../src/domain/Value.js");',
  });
  expect(selectedFiles(result)).toEqual([direct, actual, mocked]);
});

it("revisits earlier helpers as encoded imports reach new module names", () => {
  const changed = "src/domain/input.ts";
  const consumer = "tests/evaluation/consumer.test.ts";
  const result = plan([changed], {
    [changed]: "",
    [consumer]: 'import "../support/wrapper.mjs";',
    "tests/support/wrapper.mts": 'export { read } from "./reader.mjs";',
    "tests/support/reader.mts":
      'const bit = 3 % 2; export { read } from "../../src/domain/%69nput.js";',
    "tests/evaluation/unrelated.test.ts": 'import "../other/wrapper.mjs";',
  });
  expect(selectedFiles(result)).toEqual([consumer]);
});

const portableReportTests = [
  "tests/boundary/filesystem/ciSummaryText.test.ts",
  "tests/boundary/filesystem/ciTestHistory.test.ts",
  "tests/boundary/filesystem/ciTestReports.test.ts",
  "tests/boundary/filesystem/ciTestReportSourceContainment.test.ts",
  "tests/boundary/filesystem/ciTestSequencer.test.ts",
];
const timingReportTests = [
  "tests/boundary/filesystem/ciFailureReport.test.ts",
  "tests/boundary/filesystem/ciFailureReportBudget.test.ts",
  "tests/boundary/filesystem/ciFeedback.test.ts",
  "tests/boundary/filesystem/ciJobTimingsBatch.test.ts",
];
const jobTimings = "scripts/ci/job-timings.mjs";
const testingGuides = ["docs/development/testing.md", "docs/testing-lanes.md"];
const routingTests = [
  "tests/boundary/filesystem/ciChangePlanLifecycleScripts.test.ts",
  "tests/boundary/filesystem/ciChangeScope.test.ts",
  "tests/boundary/filesystem/ciFeedback.test.ts",
  "tests/boundary/filesystem/ciPrEvents.test.ts",
  "tests/boundary/filesystem/ciQualification.test.ts",
  "tests/boundary/filesystem/ciRequiredLanes.test.ts",
  "tests/boundary/filesystem/ciTestReports.test.ts",
  "tests/evaluation/ciTestSelection.test.ts",
  "tests/process-global/curatedWindowsLane.test.ts",
];

it("selects the CI routing tests for the path table and falls back for unknown inputs", () => {
  const table = "scripts/ci/scopes.mjs";
  const changed = "tests/evaluation/extra.test.ts";
  const sources: Record<string, string> = {
    ...Object.fromEntries(routingTests.map((test) => [test, ""])),
    [table]: "",
    "CHANGELOG.md": "",
    [changed]: "",
    "tests/evaluation/unrelated.test.ts": "",
    "src/domain/example.ts": "",
  };
  expect(selectedFiles(plan([table], sources))).toEqual(routingTests);
  expect(
    selectedFiles(plan([table, "CHANGELOG.md", changed], sources)),
  ).toEqual([...routingTests, changed].sort());
  for (const owner of routingTests) {
    const { [owner]: _missing, ...remaining } = sources;
    expectFullPlan(
      plan([table], remaining),
      `Missing test owner ${owner} for ${table}`,
    );
  }
  expectFullPlan(plan([table], {}), `Missing lane path change input: ${table}`);
  expectFullPlan(
    plan([table, "src/domain/example.ts"], sources),
    "Mixed lane path change: src/domain/example.ts",
  );
  expectFullPlan(
    plan([table, "scripts/ci/lanes.mjs"], sources),
    "Shared boundary: scripts/ci/lanes.mjs",
  );
});

const verifierWorkflowInventory = () => {
  const common = [
    "tests/boundary/filesystem/ciCachePolicy.test.ts",
    "tests/boundary/filesystem/ciChangeScope.test.ts",
    "tests/boundary/filesystem/ciJobTimings.test.ts",
    "tests/boundary/filesystem/ciRequiredLanes.test.ts",
    "tests/boundary/filesystem/workflowActionPinning.test.ts",
  ];
  const checkout = "tests/boundary/filesystem/ciProviderCheckouts.test.ts";
  const download = "tests/boundary/filesystem/nativeProfileDownload.test.ts";
  const dedicated: Record<string, string[]> = {
    [checkout]: [
      "ghidra-bridge-sources",
      "real-agentenv",
      "real-apk-signature",
      "real-binary-layout",
      "real-browser",
      "real-cutter",
      "real-ghidra-windows",
      "real-go-binary",
      "real-hopper",
      "real-hopper-linux",
      "real-javascript-recovery",
      "real-recorded-crash",
      "real-web-network-captures",
      "real-web-runtime",
      "real-web-source-map",
    ],
    [download]: ["real-web-network-captures"],
    "tests/boundary/cli/cutterVerifierPlatform.test.ts": ["real-cutter"],
    "tests/boundary/filesystem/ciBuildArchives.test.ts": [
      "nix",
      "real-client-registration",
      "real-termux",
    ],
    "tests/boundary/filesystem/ciCodeqlScope.test.ts": ["codeql"],
    "tests/boundary/filesystem/ciFeedback.test.ts": ["mutation"],
    "tests/boundary/filesystem/mutationWorkflow.test.ts": ["mutation"],
    "tests/boundary/filesystem/reverseToolsMutationConfig.test.ts": [
      "mutation",
    ],
    "tests/boundary/filesystem/ghidraBridgeSources.test.ts": [
      "ghidra-bridge-sources",
    ],
    "tests/boundary/filesystem/nixRegistration.test.ts": ["nix"],
    "tests/boundary/filesystem/nixToolchain.test.ts": ["nix"],
    "tests/boundary/filesystem/nixWorkflow.test.ts": ["nix"],
    "tests/boundary/filesystem/realJvmArchivesWorkflow.test.ts": [
      "real-jvm-archives",
    ],
    "tests/boundary/filesystem/releaseWorkflow.test.ts": [
      "website-check",
      "website-contributors",
      "website-pages",
    ],
    "tests/conformance/providers/ghidra/realGhidraWindowsWorkflow.test.ts": [
      "real-ghidra-windows",
    ],
    "tests/evaluation/providerRequiredCases.test.ts": [
      "real-packet-capture",
      "real-signal-recording",
    ],
  };
  const workflows = new Set([
    "pages",
    "real-android-metadata",
    "real-evm-interface",
    "real-jvm-class-identity",
    "real-jvm-source",
    "real-rizin",
    "sqlite-runtime",
    ...Object.values(dedicated).flat(),
  ]);
  return { common, checkout, download, dedicated, workflows };
};

it("runs the shared build archive checks for all three workflow consumers", () => {
  const { common, dedicated } = verifierWorkflowInventory();
  const archive = "scripts/ci/archive-build-sources.sh";
  const consumers = ["nix", "real-client-registration", "real-termux"].map(
    (name) => `.github/workflows/${name}.yml`,
  );
  const expected = [
    ...common,
    ...Object.entries(dedicated).flatMap(([test, names]) =>
      names.includes("nix") ? [test] : [],
    ),
  ].sort();
  const extra = "tests/evaluation/extra.test.ts";
  const sources = Object.fromEntries(
    [archive, ...consumers, ...expected, extra, ...testingGuides].map(
      (path) => [path, ""],
    ),
  );

  expect(selectedFiles(plan([archive], sources))).toEqual(expected);
  const paths = [archive, ...consumers, extra, ...testingGuides];
  expect(selectedFiles(plan(paths, sources))).toEqual(
    [...expected, extra].sort(),
  );
  const helper = "tests/support/workflowSteps.ts";
  const reader = "tests/evaluation/reader.test.ts";
  expect(
    selectedFiles(
      plan([...paths, helper], {
        ...sources,
        [helper]: "",
        [reader]: 'import "../support/workflowSteps.js";',
      }),
    ),
  ).toEqual([...expected, extra, reader].sort());
  for (const path of [archive, ...consumers, ...expected]) {
    const { [path]: _removed, ...rest } = sources;
    expect(plan([archive], rest).mode, path).toBe("full");
  }
  for (const path of [
    ".github/workflows/real-browser.yml",
    "scripts/verify/termux/emulator.sh",
    "src/domain/example.ts",
  ])
    expect(plan([archive, path], { ...sources, [path]: "" }).mode, path).toBe(
      "full",
    );
});

it("selects shared and dedicated verifier workflow tests with their changed consumers", () => {
  const { common, checkout, download, dedicated, workflows } =
    verifierWorkflowInventory();
  const table = "scripts/ci/scopes.mjs";
  const sqlite = ".github/workflows/sqlite-runtime.yml";
  const capture = ".github/workflows/real-web-network-captures.yml";
  const helper = "tests/support/workflowGit.ts";
  const consumer = "tests/boundary/filesystem/checkouts.test.ts";
  const changed = "tests/evaluation/extra.test.ts";
  const notes = "tests/boundary/filesystem/releaseNotes.test.ts";
  const guideReader = "tests/evaluation/guideReader.test.ts";
  const sources: Record<string, string> = {
    ...Object.fromEntries(
      [...common, ...routingTests, ...Object.keys(dedicated)].map((file) => [
        file,
        "",
      ]),
    ),
    ...Object.fromEntries(
      [...workflows].map((name) => [`.github/workflows/${name}.yml`, ""]),
    ),
    [table]: "",
    [helper]: "",
    [consumer]: 'import "../../support/workflowGit.js";',
    [changed]: "",
    "CHANGELOG.md": "",
    [notes]: 'readFile("CHANGELOG.md");',
    ...Object.fromEntries(testingGuides.map((path) => [path, ""])),
    [guideReader]: 'readFile("docs/testing-lanes.md");',
    "tests/evaluation/unrelated.test.ts": "",
  };
  for (const name of workflows) {
    const workflow = `.github/workflows/${name}.yml`;
    const expected = [
      ...common,
      ...Object.entries(dedicated)
        .filter(([, names]) => names.includes(name))
        .map(([test]) => test),
    ].toSorted();
    expect(selectedFiles(plan([workflow], sources)), name).toEqual(expected);
    const withTable = [workflow, table, "CHANGELOG.md", changed];
    expect(selectedFiles(plan(withTable, sources)), name).toEqual(
      [...new Set([...routingTests, ...expected, notes, changed])].sort(),
    );
    for (const path of [workflow, ...expected]) {
      const { [path]: _removed, ...rest } = sources;
      expect(plan([workflow], rest), `${name} without ${path}`).toMatchObject({
        mode: "full",
      });
      expect(
        plan(withTable, rest).mode,
        `${name} and table without ${path}`,
      ).toBe("full");
    }
  }
  for (const other of [
    helper,
    ...testingGuides,
    ".github/workflows/real-new.yml",
  ])
    expect(
      plan([sqlite, table, other], { ...sources, [other]: "" }),
      other,
    ).toMatchObject({
      mode: "full",
    });
  for (const [name, input] of [
    ["codeql", ".github/codeql/production.yml"],
    ["codeql", "scripts/ci/codeql-scope.mjs"],
    ["nix", "nix/test-vm.nix"],
  ] as const) {
    const workflow = `.github/workflows/${name}.yml`;
    expect(
      plan([workflow, input], { ...sources, [input]: "" }),
      input,
    ).toMatchObject({
      mode: "full",
    });
  }
  const paths = [sqlite, capture, helper, changed];
  expect(selectedFiles(plan(paths, sources))).toEqual(
    [...common, checkout, download, consumer, changed].toSorted(),
  );
  const withNotes = [...paths, "CHANGELOG.md", ...testingGuides];
  expect(selectedFiles(plan(withNotes, sources))).toEqual(
    [
      ...common,
      checkout,
      download,
      consumer,
      changed,
      notes,
      guideReader,
    ].toSorted(),
  );
  for (const path of withNotes) {
    const { [path]: _removed, ...rest } = sources;
    expect(plan(withNotes, rest)).toMatchObject({ mode: "full" });
  }
  for (const other of [
    ".github/workflows/ci.yml",
    ".github/workflows/real-new.yml",
    "README.md",
    "src/domain/Value.ts",
    "tests/support/other.ts",
  ])
    expect(plan([sqlite, other], { ...sources, [other]: "" })).toMatchObject({
      mode: "full",
    });
});

it("selects the policy tests for changes to the pull request title workflow", () => {
  const workflow = ".github/workflows/pr-title.yml";
  const titles = "tests/boundary/filesystem/ciPrEvents.test.ts";
  const sources = {
    "tests/boundary/filesystem/ciChangeScope.test.ts": "",
    [titles]: "",
    "tests/boundary/filesystem/ciRequiredLanes.test.ts": "",
    "tests/boundary/filesystem/workflowActionPinning.test.ts": "",
    "tests/boundary/filesystem/unrelated.test.ts": "",
  };
  const result = plan([workflow], sources);
  expect(result).toMatchObject({ mode: "selected", shards: 1 });
  expect(selectedFiles(result)).toEqual([
    "tests/boundary/filesystem/ciChangeScope.test.ts",
    titles,
    "tests/boundary/filesystem/ciRequiredLanes.test.ts",
    "tests/boundary/filesystem/workflowActionPinning.test.ts",
  ]);
  const { [titles]: _missing, ...withoutTitleTest } = sources;
  expectFullPlan(
    plan([workflow], withoutTitleTest),
    `Missing test owner ${titles} for ${workflow}`,
  );
  expectFullPlan(
    plan([workflow, ".github/workflows/ci.yml"], sources),
    "Input is not traced to tests: .github/workflows/ci.yml",
  );
});

const releaseWorkflowTests = [
  "tests/boundary/filesystem/ciVerifiedPackage.test.ts",
  "tests/boundary/filesystem/mcpRegistryPublication.test.ts",
  "tests/boundary/filesystem/releaseCheckpoint.test.ts",
  "tests/boundary/filesystem/releaseRecovery.test.ts",
  "tests/boundary/filesystem/releaseWorkflow.test.ts",
];

it("keeps release guide readers and checkout helper consumers with the release workflows", () => {
  const workflow = ".github/workflows/release.yml";
  const recovery = ".github/workflows/release-recovery.yml";
  const guide = "docs/development/releasing.md";
  const helper = "tests/support/workflowGit.ts";
  const reader = "tests/evaluation/guideReader.test.ts";
  const checkout = "tests/boundary/filesystem/checkouts.test.ts";
  const owners = [
    ...verifierWorkflowInventory().common,
    ...releaseWorkflowTests,
  ];
  const sources: Record<string, string> = {
    ...Object.fromEntries(
      [workflow, recovery, guide, helper, ...owners].map((path) => [path, ""]),
    ),
    [reader]: 'readFile("docs/development/releasing.md");',
    [checkout]: 'import "../../support/workflowGit.js";',
  };
  const files = [workflow, recovery, guide, helper];
  expect(selectedFiles(plan(files, sources))).toEqual(
    [...owners, reader, checkout].toSorted(),
  );
  for (const input of [guide, helper]) {
    const { [input]: _missing, ...remaining } = sources;
    expect(plan(files, remaining).mode).toBe("full");
  }
});

it.each([
  {
    kind: "release workflow",
    inputs: [
      ".github/workflows/release.yml",
      ".github/workflows/release-recovery.yml",
    ],
    dedicated: releaseWorkflowTests,
    unrelated: "scripts/ci/release-recovery.mjs",
  },
  {
    kind: "release recovery",
    inputs: ["scripts/ci/release-recovery.mjs"],
    dedicated: [
      ...releaseWorkflowTests,
      "tests/boundary/filesystem/ciCodeqlScope.test.ts",
      "tests/process-global/curatedWindowsLane.test.ts",
    ],
    unrelated: ".github/workflows/release-recovery.yml",
  },
  {
    kind: "comment checker",
    inputs: [
      "scripts/lint/new-comments.mjs",
      "scripts/lint/fixture-comments.mjs",
    ],
    dedicated: [
      "tests/boundary/filesystem/ciPrEvents.test.ts",
      "tests/boundary/filesystem/ciTestReports.test.ts",
      "tests/boundary/filesystem/newComments.test.ts",
    ],
    unrelated: "scripts/ci/release-recovery.mjs",
  },
  {
    kind: "module owners",
    inputs: ["scripts/ci/test-owners.mjs"],
    dedicated: [...routingTests, ...Object.values(MODULE_TEST_OWNERS).flat()],
    unrelated: "scripts/ci/test-references.mjs",
  },
  {
    kind: "test references",
    inputs: ["scripts/ci/test-references.mjs"],
    dedicated: [
      ...routingTests,
      "tests/boundary/filesystem/nixWorkflow.test.ts",
    ],
    unrelated: "scripts/ci/change-plan.mjs",
  },
  {
    kind: "change planner",
    inputs: ["scripts/ci/change-plan.mjs", "scripts/ci/change-plan.d.mts"],
    dedicated: routingTests,
    unrelated: "scripts/ci/scopes.mjs",
  },
  {
    kind: "portable report",
    inputs: ["scripts/ci/test-history.mjs", "scripts/ci/test-report.mjs"],
    dedicated: portableReportTests,
    unrelated: "scripts/ci/static-check-report.mjs",
  },
  {
    kind: "static report",
    inputs: [
      "scripts/ci/duplicate-report-path.mjs",
      "scripts/ci/static-check-report.mjs",
    ],
    dedicated: [
      "tests/boundary/filesystem/ciFailureReport.test.ts",
      "tests/boundary/filesystem/ciFeedback.test.ts",
      "tests/boundary/filesystem/ciStaticArtifacts.test.ts",
      "tests/boundary/filesystem/staticCheckReports.test.ts",
      "tests/boundary/filesystem/staticTaskCache.test.ts",
      "tests/boundary/filesystem/typedLintRules.test.ts",
    ],
    unrelated: "scripts/ci/test-history.mjs",
  },
  {
    kind: "timing report",
    inputs: [
      ".github/workflows/ci-timings.yml",
      "scripts/ci/failure-report.d.mts",
      "scripts/ci/failure-report.mjs",
      "scripts/ci/job-timings-batch.mjs",
    ],
    dedicated: timingReportTests,
    unrelated: ".github/workflows/cache-retention.yml",
  },
  {
    kind: "job timings",
    inputs: [jobTimings],
    dedicated: [...portableReportTests, ...timingReportTests],
    unrelated: "scripts/ci/test-history.mjs",
  },
  {
    kind: "cache retention",
    inputs: [
      ".github/workflows/cache-retention.yml",
      "scripts/ci/cache-retention.mjs",
    ],
    dedicated: ["tests/boundary/filesystem/ciCacheRetention.test.ts"],
    unrelated: ".github/workflows/ci-timings.yml",
  },
  {
    kind: "platform gate",
    inputs: [
      "scripts/ci/darwin-gate-candidates.mjs",
      "scripts/ci/darwin-gated-tests.mjs",
    ],
    dedicated: [
      "tests/boundary/cli/developmentTests.test.ts",
      "tests/boundary/filesystem/ciDarwinGatedTests.test.ts",
      "tests/boundary/filesystem/ciTestProjects.test.ts",
      "tests/boundary/filesystem/ciTestReports.test.ts",
      "tests/evaluation/ciTestSelection.test.ts",
      "tests/process-global/curatedWindowsLane.test.ts",
    ],
    unrelated: "scripts/ci/cache-retention.mjs",
  },
])(
  "checks all $kind inputs together and isolates them from other edits",
  ({ kind, inputs, dedicated, unrelated }) => {
    const owners = [
      ...new Set([
        "tests/boundary/filesystem/ciCachePolicy.test.ts",
        "tests/boundary/filesystem/ciChangeScope.test.ts",
        "tests/boundary/filesystem/ciJobTimings.test.ts",
        "tests/boundary/filesystem/ciRequiredLanes.test.ts",
        "tests/boundary/filesystem/workflowActionPinning.test.ts",
        ...dedicated,
      ]),
    ];
    const other = "tests/boundary/filesystem/unrelated.test.ts";
    const sources = Object.fromEntries(
      [
        ...inputs,
        ...owners,
        unrelated,
        jobTimings,
        other,
        "CHANGELOG.md",
        ...testingGuides,
        "docs/unrelated.md",
        "src/value.ts",
      ].map((file) => [file, ""]),
    );
    for (const path of inputs) {
      expect(selectedFiles(plan([path], sources))).toEqual(owners.toSorted());
      for (const owner of owners) {
        const { [owner]: _missing, ...rest } = sources;
        expectFullPlan(
          plan([path], rest),
          `Missing test owner ${owner} for ${path}`,
        );
      }
    }
    const changed = [...inputs, other, "CHANGELOG.md", ...testingGuides];
    expect(selectedFiles(plan(changed, sources))).toEqual(
      [...owners, other].toSorted(),
    );
    for (const missing of inputs) {
      const { [missing]: _missing, ...rest } = sources;
      expectFullPlan(
        plan([missing], rest),
        `Missing ${kind} input: ${missing}`,
      );
      const remaining = inputs.filter((path) => path !== missing);
      if (remaining.length)
        expectFullPlan(
          plan(remaining, rest),
          `Missing ${kind} input: ${missing}`,
        );
    }
    for (const missing of [other, "CHANGELOG.md", ...testingGuides]) {
      const { [missing]: _missing, ...rest } = sources;
      expectFullPlan(
        plan(changed, rest),
        `Missing ${kind} change input: ${missing}`,
      );
    }
    for (const shared of [
      "scripts/ci/plan.mjs",
      "scripts/ci/test-selection.mjs",
      "scripts/ci/test-plan.mjs",
      "scripts/ci/test-plan.d.mts",
      "scripts/ci/github-api.mjs",
      "scripts/ci/summary-text.mjs",
    ])
      expectFullPlan(
        plan([...inputs, shared], sources),
        `Shared boundary: ${shared}`,
      );
    for (const path of ["src/value.ts", "docs/unrelated.md"])
      expectFullPlan(
        plan([...changed, path], sources),
        `Mixed ${kind} change: ${path}`,
      );
    for (const otherGroup of [unrelated, jobTimings])
      if (!inputs.includes(otherGroup))
        expect(plan([...inputs, otherGroup], sources)).toMatchObject({
          mode: "full",
        });
  },
);

it.each([
  "scripts/ci/coverage-blob-reporter.mjs",
  "scripts/ci/coverage-files-reporter.mjs",
  "scripts/ci/coverage-merge-provider.mjs",
  "scripts/ci/coverage-ranges.mjs",
])("selects the full-coverage report tests for %s", (path) => {
  const owners = [
    "tests/boundary/filesystem/ciChangeScope.test.ts",
    "tests/boundary/filesystem/ciCoverageReports.test.ts",
    "tests/boundary/filesystem/ciFeedback.test.ts",
    "tests/boundary/filesystem/ciRequiredLanes.test.ts",
    "tests/boundary/filesystem/ciTestReports.test.ts",
    "tests/boundary/filesystem/knipBuild.test.ts",
  ];
  const tests = Object.fromEntries(owners.map((test) => [test, ""]));
  const sources = {
    ...tests,
    [path]: "",
    "tests/boundary/filesystem/unrelated.test.ts": "",
  };
  expect(selectedFiles(plan([path], sources))).toEqual(owners);
  expectFullPlan(plan([path], tests), `Missing coverage reporter ${path}`);
  for (const owner of owners) {
    const { [owner]: _missing, ...remaining } = sources;
    expectFullPlan(
      plan([path], remaining),
      `Missing test owner ${owner} for ${path}`,
    );
  }
  for (const shared of [
    "scripts/ci/test-blob-reporter.mjs",
    "scripts/ci/junit-reporter.mjs",
    "scripts/ci/test-timing-reporter.mjs",
  ])
    expectFullPlan(plan([path, shared], sources), `Shared boundary: ${shared}`);
});

it("selects a registry guard when a named test changes or moves", () => {
  const registered =
    "tests/boundary/providers/sampleRegistryProviderCatalog.test.ts";
  const moved = "tests/boundary/providers/sampleRegistryMoved.test.ts";
  const guard = "tests/evaluation/sampleRegistryGuard.test.ts";
  const inventory = "tests/boundary/filesystem/ciTestProjects.test.ts";
  const sources = {
    [inventory]: "",
    "tests/support/lifecycleRegistry.ts": `export const paths = ["${registered}"];`,
    "tests/support/lifecycleCoverage.ts":
      'export { paths } from "./lifecycleRegistry.js";',
    [guard]: 'import "../support/lifecycleCoverage.js";',
    "tests/boundary/providers/sampleRegistryUnrelated.test.ts": "",
  };
  expect(
    selectedFiles(plan([registered], { ...sources, [registered]: "" })),
  ).toEqual([registered, guard]);
  expect(selectedFiles(plan([registered], sources))).toEqual([
    inventory,
    guard,
  ]);
  expect(
    selectedFiles(plan([registered, moved], { ...sources, [moved]: "" })),
  ).toEqual([inventory, moved, guard]);
});

it("traces changed tests through JS aliases, encoded imports and relative URLs", () => {
  const first = "tests/evaluation/First.test.ts";
  const second = "tests/evaluation/Second.test.ts";
  const encoded = "tests/evaluation/encoded.test.ts";
  const plain = "tests/evaluation/plain.test.ts";
  const relative = "tests/evaluation/First.test.js/relative.test.ts";
  const result = plan([first, second], {
    [first]: "",
    [second]: "",
    [encoded]: 'import "./helper.js";',
    "tests/evaluation/helper.ts": 'import "./Second%2etest%2ejs";',
    [plain]: 'import "./First.test.js";',
    [relative]: 'new URL(".", import.meta.url);',
    "tests/evaluation/other.test.ts": 'import "./other.js";',
  });
  expect(selectedFiles(result)).toEqual([
    relative,
    first,
    second,
    encoded,
    plain,
  ]);
});

it("keeps named tests and fixture readers together in mixed changes", () => {
  const first = "src/domain/First.test.ts";
  const second = "src/domain/Second.test.ts";
  const fixture = "tests/fixtures/cards/item.json";
  const reader = "tests/evaluation/reader.test.ts";
  const registry = "tests/evaluation/registry.test.ts";
  const template = "tests/evaluation/template.test.ts";
  const result = plan([first, second, fixture], {
    [first]: "",
    [second]: "",
    [fixture]: "{}",
    [reader]: `readFileSync("${fixture}");`,
    [registry]: `const files = ["${second}"];`,
    [template]: "new URL(`../fixtures/cards/${name}`, import.meta.url);",
    "tests/evaluation/other.test.ts": 'const file = "other/Second.test.ts";',
  });
  expect(selectedFiles(result)).toEqual([
    first,
    second,
    reader,
    registry,
    template,
  ]);
});

it("runs the inventory owner, not the complete suite, when a change only removes tests", () => {
  const owner = "tests/boundary/filesystem/ciTestProjects.test.ts";
  const removed = "src/domain/Removed.test.ts";
  const sources = {
    [owner]: "",
    "src/domain/Scans.test.ts": "readdirSync(here);",
    "src/domain/Kept.test.ts": 'import "./Kept.js";',
    "src/application/Scans.test.ts": "readdirSync(here);",
  };
  const result = plan([removed], sources);
  expect(selectedFiles(result)).toEqual(["src/domain/Scans.test.ts", owner]);
  expect(result.reason).toBe("Affected tests: 1 inventory, 1 beside");
  expect(selectedFiles(plan([removed], { ...sources, [removed]: "" }))).toEqual(
    [removed],
  );
  const { [owner]: _missing, ...withoutOwner } = sources;
  expectFullPlan(
    plan([removed], withoutOwner),
    `Missing test owner ${owner} for ${removed}`,
  );
  expectFullPlan(
    plan([removed, "src/process/Shared.ts"], sources),
    "Shared boundary: src/process/Shared.ts",
  );
});

it("selects a leaf adapter's tests by its name and directory across test projects", () => {
  const sources = {
    "src/jeb/JebMcpDeadline.ts": "",
    "tests/boundary/providers/jebMcpTimeout.test.ts": "",
    "tests/boundary/mcp/jebMcp.test.ts": "",
    "tests/acceptance/providers/jebConfigurationIsolation.test.ts": "",
    "tests/boundary/providers/adb/adbBugreport.test.ts": "",
    "tests/boundary/providers/ghidraJava.test.ts": "",
  };
  expect(selectedFiles(plan(["src/jeb/JebMcpDeadline.ts"], sources))).toEqual([
    "tests/acceptance/providers/jebConfigurationIsolation.test.ts",
    "tests/boundary/mcp/jebMcp.test.ts",
    "tests/boundary/providers/jebMcpTimeout.test.ts",
  ]);
  expect(selectedFiles(plan(["src/adb/AdbProvider.ts"], sources))).toEqual([
    "tests/boundary/providers/adb/adbBugreport.test.ts",
  ]);
});

it("selects tests that start the built runtime beside a changed presentation owner", () => {
  const sources = {
    "src/server/Core.ts": "",
    "src/server/recovery.ts": "",
    "src/domain/Value.ts": "",
    "tests/support/launch.ts": 'spawn("scripts/rea.mjs", ["mcp"]);',
    "tests/fixtures/wrapper.ts": 'read("tests/fixtures/router.ts");',
    "tests/fixtures/router.ts": 'read("tests/fixtures/client.ts");',
    "tests/fixtures/client.ts": 'import "../support/launch.js";',
    "src/relative.test.ts":
      'new URL("server/recovery.js", import.meta.url); resolve("dist/main.js");',
    "src/server/sibling.test.ts":
      'import "./recovery.js"; resolve("dist/main.js");',
    "tests/boundary/mcp/encoded.test.ts":
      'import "../../../src/%73erver/recovery.js"; resolve("dist/main.js");',
    "tests/boundary/mcp/dot.test.ts":
      'import "../../../src/other/../server/recovery.js"; resolve("dist/main.js");',
    "tests/boundary/mcp/slash.test.ts":
      'import "../../../src//server/recovery.js"; resolve("dist/main.js");',
    "tests/boundary/mcp/unrelatedServer.test.ts":
      'import "../../support/server/recovery.js"; resolve("dist/main.js");',
    "tests/boundary/mcp/direct.test.ts":
      'import "../../../src/server/recovery.js"; resolve("dist/main.js");',
    "tests/boundary/mcp/helper.test.ts":
      'import "../../fixtures/client.js"; import "../../../src/server/recovery.js";',
    "tests/boundary/mcp/joined.test.ts":
      'import "../../../src/server/recovery.js"; join("scripts", "rea.mjs");',
    "tests/boundary/mcp/named.test.ts":
      'import "../../fixtures/wrapper.js"; import "../../../src/server/recovery.js";',
    "tests/boundary/mcp/unrelated.test.ts":
      'import "../../fixtures/client.js"; import "../../../src/domain/Value.js";',
    "tests/boundary/mcp/inProcess.test.ts":
      'import "../../../src/server/recovery.js";',
    "tests/boundary/mcp/ajv.test.ts":
      'import { Ajv2020 } from "ajv/dist/2020.js"; import "../../../src/server/recovery.js";',
  };
  expect(selectedFiles(plan(["src/server/Core.ts"], sources))).toEqual([
    "src/relative.test.ts",
    "src/server/sibling.test.ts",
    "tests/boundary/mcp/direct.test.ts",
    "tests/boundary/mcp/dot.test.ts",
    "tests/boundary/mcp/encoded.test.ts",
    "tests/boundary/mcp/helper.test.ts",
    "tests/boundary/mcp/joined.test.ts",
    "tests/boundary/mcp/named.test.ts",
    "tests/boundary/mcp/slash.test.ts",
  ]);
  expect(plan(["src/domain/Value.ts"], sources)).toMatchObject({
    reason: "Affected tests: 1 imports",
  });
});

it("ignores checker-only inputs and selects tests that read documents and assets by path", () => {
  const sources = {
    "src/domain/Value.test.ts": "",
    "tests/boundary/filesystem/docs.test.ts": 'read("docs/guide.md");',
    "tests/boundary/filesystem/docsAsset.test.ts":
      'read("docs/assets/example.png");',
    "tests/boundary/filesystem/licenses.test.ts":
      'read("licenses/npm-dependencies.txt"); read("LICENSE");',
    "tests/boundary/filesystem/issueTemplate.test.ts":
      'read(".github/ISSUE_TEMPLATE/bug_report.yml");',
  };
  expect(
    selectedFiles(
      plan(
        [
          "src/domain/Value.test.ts",
          "scripts/lib/helper.d.mts",
          "scripts/verify/example.d.mts",
          "scripts/lib/module-layers.baseline.json",
          ".git-blame-ignore-revs",
          "scripts/verify/baselines/some-guard.json",
          "scripts/verify/fixed-ceiling-registry.json",
          "scripts/verify/untyped-budget-refusal-baseline.json",
          "scripts/verify/advertised-schemas/tools/tool.json",
        ],
        sources,
      ),
    ),
  ).toEqual(["src/domain/Value.test.ts"]);
  expect(selectedFiles(plan(["docs/guide.md"], sources))).toEqual([
    "tests/boundary/filesystem/docs.test.ts",
  ]);
  expect(selectedFiles(plan(["docs/assets/example.png"], sources))).toEqual([
    "tests/boundary/filesystem/docsAsset.test.ts",
  ]);
  expect(
    selectedFiles(plan(["licenses/npm-dependencies.txt"], sources)),
  ).toEqual(["tests/boundary/filesystem/licenses.test.ts"]);
  expect(selectedFiles(plan(["LICENSE"], sources))).toEqual([
    "tests/boundary/filesystem/licenses.test.ts",
  ]);
  expect(
    selectedFiles(plan([".github/ISSUE_TEMPLATE/bug_report.yml"], sources)),
  ).toEqual(["tests/boundary/filesystem/issueTemplate.test.ts"]);
  expectFullPlan(
    plan(["docs/.vitepress/config.ts"], sources),
    "Input is not traced to tests: docs/.vitepress/config.ts",
  );
  expect(plan(["scripts/verify/baselines/x.json"], sources)).toMatchObject({
    mode: "full",
  });
});

it("selects tests under shared-boundary directories and declared fixture owners, failing closed on missing owners", () => {
  const sources = {
    "src/process/OwnedCommand.test.ts": "",
    "tests/boundary/cli/cliParityGoldens.test.ts": "",
    "tests/boundary/cli/cliContractSchemaParity.test.ts": "",
  };
  expect(
    selectedFiles(plan(["src/process/OwnedCommand.test.ts"], sources)),
  ).toEqual(["src/process/OwnedCommand.test.ts"]);
  expectFullPlan(
    plan(["src/process/OwnedCommand.ts"], sources),
    "Shared boundary: src/process/OwnedCommand.ts",
  );
  expectFullPlan(
    plan(["src/domain/analysisErrorClassification.ts"], sources),
    "Error classification: src/domain/analysisErrorClassification.ts",
  );
  expect(
    selectedFiles(
      plan(["tests/fixtures/cli-parity/error-unknown-command.txt"], sources),
    ),
  ).toEqual(["tests/boundary/cli/cliParityGoldens.test.ts"]);
  expect(
    selectedFiles(
      plan(
        ["tests/boundary/cli/cliContractSchemaParity.uncomparable.json"],
        sources,
      ),
    ),
  ).toEqual(["tests/boundary/cli/cliContractSchemaParity.test.ts"]);
  expectFullPlan(
    plan(["tests/fixtures/cli-parity/error-unknown-command.txt"], {
      "src/process/OwnedCommand.test.ts": "",
    }),
    "Missing test owner tests/boundary/cli/cliParityGoldens.test.ts for tests/fixtures/cli-parity/error-unknown-command.txt",
  );
});

it("selects target-failure conformance for a dynamically loaded reader and its dependencies", () => {
  const reader = "tests/support/targetFailure/readers/peHeaders.ts";
  const fixture = "tests/fixtures/binaryDiagnostics/peImports.ts";
  const headers = "tests/fixtures/binaryDiagnostics/peFixtureHeaders.ts";
  const cli = "tests/acceptance/peImportsCli.test.ts";
  const conformance = "tests/acceptance/targetFailureConformance.test.ts";
  const sqlite = "tests/acceptance/sqliteDatabaseCli.test.ts";
  const sources = {
    [reader]: 'import "../../../fixtures/binaryDiagnostics/peImports.js";',
    [fixture]: 'import "./peFixtureHeaders.js";',
    [headers]: "",
    [cli]: 'import "../fixtures/binaryDiagnostics/peImports.js";',
    [conformance]: 'import "../support/targetFailure/registry.js";',
    [sqlite]: "",
    "tests/support/targetFailure/registry.ts":
      'const readers = new URL("./readers/", import.meta.url); await import(new URL(name, readers).href);',
  };
  expect(selectedFiles(plan([sqlite], sources))).toEqual([sqlite]);
  expect(selectedFiles(plan([sqlite, reader], sources))).toEqual([
    sqlite,
    conformance,
  ]);
  for (const path of [fixture, headers])
    expect(selectedFiles(plan([path], sources))).toEqual([cli, conformance]);
  const { [conformance]: _missing, ...withoutOwner } = sources;
  expectFullPlan(
    plan([fixture], withoutOwner),
    `Missing test owner ${conformance} for ${reader}`,
  );
});

it("selects adapter and packaging tests for every owned bridge group and fails closed otherwise", () => {
  const packagedTests = [
    "tests/boundary/process/packageTarListing.test.ts",
    "tests/boundary/process/packedBridgeVerification.test.ts",
    "tests/conformance/package/packedTarListing.test.ts",
  ];
  const sources: Record<string, string> = {
    "src/ghidra/GhidraRawProfileDigest.test.ts": "",
    "tests/boundary/providers/ghidra/ghidraLauncher.test.ts": "",
    "tests/boundary/filesystem/ghidraBridgeSources.test.ts": "",
    "tests/boundary/providers/hopper/hopperBridgeFacade.test.ts": "",
    "tests/boundary/providers/hopper/hopperBookmarks.test.ts": "",
    "src/ida/IdaHexRaysProtocol.test.ts": "",
    "tests/boundary/providers/ida/idaQuery.test.ts": "",
    "src/cutter/CutterBridge.test.ts": "",
    "tests/boundary/providers/CutterBridgeClient.test.ts": "",
    "src/android/AndroidMetadata.test.ts": "",
    "tests/boundary/android/jadxBridge.test.ts": "",
    "src/desktop/BuildComputerController.test.ts": "",
    "tests/boundary/providers/agentEnvCapture.test.ts": "",
    "tests/boundary/web/mitmproxyCapture.test.ts": "",
    "src/native/NativeUi.test.ts": "",
    "tests/boundary/native/lldbTracer.test.ts": "",
    "tests/boundary/process/darwinProcessRunTokenReader.test.ts": "",
    "tests/boundary/native/PwndbgCoreContext.test.ts": "",
    "tests/boundary/mcp/recordedCrashMcp.test.ts": "",
    "tests/boundary/binaryDiagnostics/pwntoolsDecoderOwnership.test.ts": "",
    "tests/boundary/binaryDiagnostics/binaryLayoutCli.test.ts": "",
    "tests/evaluation/package/nativeAotDiagnostics.test.ts": "",
    "tests/boundary/process/packedBridgeVerification.test.ts": "",
    "tests/boundary/process/packageTarListing.test.ts": "",
    "tests/conformance/package/packedTarListing.test.ts": "",
    "tests/boundary/providers/adb/adbBugreport.test.ts": "",
  };
  const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
    [
      "bridge/ghidra/ReaGhidraBridge.java",
      [
        ...packagedTests,
        "src/ghidra/GhidraRawProfileDigest.test.ts",
        "tests/boundary/filesystem/ghidraBridgeSources.test.ts",
        "tests/boundary/providers/ghidra/ghidraLauncher.test.ts",
      ],
    ],
    [
      "bridge/hopper_bridge.py",
      [
        ...packagedTests,
        "tests/boundary/providers/hopper/hopperBookmarks.test.ts",
        "tests/boundary/providers/hopper/hopperBridgeFacade.test.ts",
      ],
    ],
    [
      "bridge/test_hopper_bridge.py",
      [
        "tests/boundary/providers/hopper/hopperBookmarks.test.ts",
        "tests/boundary/providers/hopper/hopperBridgeFacade.test.ts",
      ],
    ],
    [
      "bridge/ida/hexrays_queries.py",
      [
        ...packagedTests,
        "src/ida/IdaHexRaysProtocol.test.ts",
        "tests/boundary/providers/ida/idaQuery.test.ts",
      ],
    ],
    [
      "bridge/cutter/rea_bridge.py",
      [
        ...packagedTests,
        "src/cutter/CutterBridge.test.ts",
        "tests/boundary/providers/CutterBridgeClient.test.ts",
      ],
    ],
    [
      "bridge/android/ReaJadxBridge.java",
      [
        ...packagedTests,
        "src/android/AndroidMetadata.test.ts",
        "tests/boundary/android/jadxBridge.test.ts",
      ],
    ],
    [
      "bridge/agentenv/capture.py",
      [
        ...packagedTests,
        "src/desktop/BuildComputerController.test.ts",
        "tests/boundary/providers/agentEnvCapture.test.ts",
      ],
    ],
    [
      "bridge/mitmproxy/capture.py",
      [...packagedTests, "tests/boundary/web/mitmproxyCapture.test.ts"],
    ],
    [
      "bridge/native/ReaNativeUI.swift",
      [
        ...packagedTests,
        "src/native/NativeUi.test.ts",
        "tests/boundary/native/PwndbgCoreContext.test.ts",
        "tests/boundary/native/lldbTracer.test.ts",
        "tests/evaluation/package/nativeAotDiagnostics.test.ts",
      ],
    ],
    [
      "bridge/native/rea_lldb_tracer.py",
      [
        ...packagedTests,
        "src/native/NativeUi.test.ts",
        "tests/boundary/native/PwndbgCoreContext.test.ts",
        "tests/boundary/native/lldbTracer.test.ts",
        "tests/evaluation/package/nativeAotDiagnostics.test.ts",
      ],
    ],
    [
      "bridge/process/ProcessRunTokenReader.swift",
      [
        ...packagedTests,
        "tests/boundary/process/darwinProcessRunTokenReader.test.ts",
      ],
    ],
    [
      "bridge/pwndbg/core_context.py",
      [
        ...packagedTests,
        "tests/boundary/mcp/recordedCrashMcp.test.ts",
        "tests/boundary/native/PwndbgCoreContext.test.ts",
      ],
    ],
    [
      "bridge/pwntools/layout.py",
      [
        ...packagedTests,
        "tests/boundary/binaryDiagnostics/binaryLayoutCli.test.ts",
        "tests/boundary/binaryDiagnostics/pwntoolsDecoderOwnership.test.ts",
        "tests/boundary/mcp/recordedCrashMcp.test.ts",
      ],
    ],
    [
      "bridge/nativeaot/NativeAotDirectory.java",
      [
        "tests/boundary/filesystem/ghidraBridgeSources.test.ts",
        "tests/boundary/providers/ghidra/ghidraLauncher.test.ts",
        "tests/evaluation/package/nativeAotDiagnostics.test.ts",
      ],
    ],
  ];
  for (const [bridgeFile, expected] of cases)
    expect(selectedFiles(plan([bridgeFile], sources)), bridgeFile).toEqual(
      [...expected].toSorted(),
    );

  const combined = plan(
    [
      "src/ghidra/First.ts",
      "src/ghidra/Second.ts",
      "bridge/ghidra/ReaGhidraBridge.java",
      "src/adb/Other.ts",
    ],
    sources,
  );
  expect(selectedFiles(combined)).toEqual(
    [
      ...packagedTests,
      "src/ghidra/GhidraRawProfileDigest.test.ts",
      "tests/boundary/filesystem/ghidraBridgeSources.test.ts",
      "tests/boundary/providers/ghidra/ghidraLauncher.test.ts",
      "tests/boundary/providers/adb/adbBugreport.test.ts",
    ].toSorted(),
  );

  const omit = (target: string) =>
    Object.fromEntries(
      Object.entries(sources).filter(([path]) => path !== target),
    );
  expectFullPlan(
    plan(
      ["bridge/ghidra/ReaGhidraBridge.java"],
      omit("tests/boundary/process/packedBridgeVerification.test.ts"),
    ),
    "Missing test owner tests/boundary/process/packedBridgeVerification.test.ts for bridge/ghidra/ReaGhidraBridge.java",
  );
  expectFullPlan(
    plan(
      ["bridge/process/ProcessRunTokenReader.swift"],
      omit("tests/boundary/process/darwinProcessRunTokenReader.test.ts"),
    ),
    "Missing test owner tests/boundary/process/darwinProcessRunTokenReader.test.ts for bridge/process/ProcessRunTokenReader.swift",
  );
  expectFullPlan(
    plan(
      ["bridge/cutter/rea_bridge.py"],
      omit("tests/boundary/providers/CutterBridgeClient.test.ts"),
    ),
    "Missing test owner tests/boundary/providers/CutterBridgeClient.test.ts for bridge/cutter/rea_bridge.py",
  );
  expectFullPlan(
    plan(["bridge/ghidra/notes.txt"], sources),
    "Input is not traced to tests: bridge/ghidra/notes.txt",
  );
  expectFullPlan(
    plan(["bridge/unknown/helper.py"], sources),
    "Input is not traced to tests: bridge/unknown/helper.py",
  );
});

it("selects ZIP64 consumer tests after a shared tail reader change", () => {
  const reader = "src/resources/Zip64TailReader.ts";
  const unitTest = "src/artifacts/Zip64TailReader.test.ts";
  const consumerTests = [
    "src/artifacts/Zip64TailCompatibility.test.ts",
    "src/artifacts/ZipArtifactReader.test.ts",
    "src/artifacts/ZipMemberRegion.test.ts",
    "tests/acceptance/artifactZipLeadingBytes.test.ts",
    "tests/acceptance/artifactZipOptionalZip64.test.ts",
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
    "tests/boundary/filesystem/zip64LeadingBytes.test.ts",
    "tests/boundary/filesystem/zipArchiveContents.test.ts",
    "tests/boundary/providers/desktopEmptyZip.test.ts",
    "tests/boundary/providers/desktopZipComments.test.ts",
    "tests/boundary/providers/desktopZipPython.test.ts",
  ];
  const sources = {
    [reader]: "",
    [unitTest]: 'import "../resources/Zip64TailReader.js";',
    ...Object.fromEntries(consumerTests.map((path) => [path, ""])),
    "tests/acceptance/unrelatedArtifact.test.ts": "",
  };
  expect(selectedFiles(plan([reader], sources))).toEqual(
    [unitTest, ...consumerTests].toSorted(),
  );
});

it("includes the declared integration test for managed pointer row changes", () => {
  const changed = "src/domain/managed/managedMemberPointers.ts";
  const direct = "src/dotnet/ManagedMemberPointerBudget.test.ts";
  const owner = "src/dotnet/ManagedMemberPointers.test.ts";
  const sources = {
    [changed]: "",
    [direct]: 'import "../domain/managed/managedMemberPointers.js";',
  };
  expect(selectedFiles(plan([changed], { ...sources, [owner]: "" }))).toEqual([
    direct,
    owner,
  ]);
  expectFullPlan(
    plan([changed], sources),
    `Missing test owner ${owner} for ${changed}`,
  );
});

it.each([
  "scripts/verify-example.mjs",
  "scripts/lib/example.mjs",
  "scripts/lib/example.js",
  "scripts/lib/example.ts",
])(
  "includes the verifier CDP inventory when selecting tests for %s",
  (path) => {
    const inventory = "tests/evaluation/verifierCdpCommands.test.ts";
    const consumer = "tests/boundary/filesystem/verifier.test.ts";
    const sources = {
      [inventory]: "",
      [consumer]: `import "../../../${path}";`,
      [path]: "",
    };

    expect(selectedFiles(plan([path], sources))).toEqual([consumer, inventory]);
  },
);

it("preserves full selection and skips scripts outside the CDP inventory", () => {
  const consumer = "tests/boundary/filesystem/verifier.test.ts";
  const sources = {
    "tests/evaluation/verifierCdpCommands.test.ts": "",
    [consumer]: 'import "../../../scripts/lib/example.mts";',
    "scripts/lib/example.mts": "",
    "scripts/verify-unused.mjs": "",
  };

  expect(selectedFiles(plan(["scripts/lib/example.mts"], sources))).toEqual([
    consumer,
  ]);
  expect(selectedFiles(plan([consumer], sources))).toEqual([consumer]);
  expectFullPlan(
    plan(["scripts/verify-unused.mjs"], sources),
    "No test imports, names or sits beside a changed path",
  );
});

it("traces shared script modules to their tests and falls back for other consumers", () => {
  const sources = {
    "scripts/lib/shared.mjs": "",
    "scripts/lib/wrapper.mjs": 'export * from "./shared.mjs";',
    "scripts/verify-thing.mjs": 'import "./lib/wrapper.mjs";',
    "scripts/lib/unused.mjs": "",
    "tests/boundary/filesystem/shared.test.ts":
      'import "../../../scripts/lib/shared.mjs";',
    "tests/boundary/filesystem/verifier.test.ts":
      'await import("../../../scripts/verify-thing.mjs");',
    "tests/boundary/filesystem/other.test.ts": "",
    "package.json":
      '{"scripts":{"verify:thing":"node scripts/verify-thing.mjs"}}',
  };
  expect(selectedFiles(plan(["scripts/lib/shared.mjs"], sources))).toEqual([
    "tests/boundary/filesystem/shared.test.ts",
    "tests/boundary/filesystem/verifier.test.ts",
  ]);
  const fixtureSources = {
    ...sources,
    "scripts/fixtures/managed/pe.mjs": "",
    "scripts/verify/managed/conformance.mjs":
      'import "../../fixtures/managed/pe.mjs";',
    "tests/boundary/providers/dotnet/pe.test.ts":
      'import "../../../../scripts/fixtures/managed/pe.mjs";',
    "tests/boundary/providers/dotnet/conformance.test.ts":
      'const v = "scripts/verify/managed/conformance.mjs";',
  };
  expect(
    selectedFiles(plan(["scripts/fixtures/managed/pe.mjs"], fixtureSources)),
  ).toEqual([
    "tests/boundary/providers/dotnet/conformance.test.ts",
    "tests/boundary/providers/dotnet/pe.test.ts",
  ]);
  expectFullPlan(
    plan(["scripts/fixtures/managed/pe.mjs"], {
      ...fixtureSources,
      "package.json":
        '{"scripts":{"fixtures:pe":"node scripts/fixtures/managed/pe.mjs"}}',
    }),
    "Script consumer is not traced: package.json uses scripts/fixtures/managed/pe.mjs",
  );
  expectFullPlan(
    plan(["scripts/lib/shared.mjs"], {
      ...sources,
      "scripts/build.mjs": 'import { x } from "./lib/wrapper.mjs";',
    }),
    "Script consumer is not traced: scripts/build.mjs uses scripts/lib/wrapper.mjs",
  );
  expectFullPlan(
    plan(["scripts/lib/shared.mjs"], {
      ...sources,
      "package.json": '{"scripts":{"x":"node scripts/lib/shared.mjs"}}',
    }),
    "Script consumer is not traced: package.json uses scripts/lib/shared.mjs",
  );
  for (const files of [
    ["scripts/lib/unused.mjs"],
    ["scripts/lib/unused.mjs", "tests/boundary/filesystem/other.test.ts"],
  ])
    expectFullPlan(
      plan(files, sources),
      "No test reaches shared script module: scripts/lib/unused.mjs",
    );
  const loaded = {
    "scripts/lib/startup.mts": "",
    "scripts/lib/lifecycle.mjs":
      'await importVerifierSource(new URL("./startup.mts", import.meta.url).href, import.meta.url);',
    "scripts/verify-runtime.mjs": 'import "./lib/lifecycle.mjs";',
    "tests/boundary/filesystem/startup.test.ts":
      'import "../../../scripts/lib/startup.mts";',
    "tests/boundary/filesystem/lifecycle.test.ts":
      'import "../../../scripts/lib/lifecycle.mjs";',
    "tests/boundary/filesystem/runtimeVerifier.test.ts":
      'spawn(process.execPath, ["scripts/verify-runtime.mjs"]);',
  };
  expect(selectedFiles(plan(["scripts/lib/startup.mts"], loaded))).toEqual([
    "tests/boundary/filesystem/lifecycle.test.ts",
    "tests/boundary/filesystem/runtimeVerifier.test.ts",
    "tests/boundary/filesystem/startup.test.ts",
  ]);
  expect(
    selectedFiles(
      plan(
        [
          "scripts/lib/shared.mjs",
          "tests/support/analysis-efficiency/test_eval.py",
        ],
        {
          ...sources,
          "package.json":
            '{"scripts":{"verify:shared":"node scripts/verify-shared.mjs"}}',
          "tsconfig.scripts.json": '{"include":["scripts/lib/shared.mjs"]}',
          "stryker.config.mjs": 'import "./scripts/lib/shared.mjs";',
          "scripts/check-doc-facts.mjs": 'import "./lib/shared.mjs";',
          "scripts/ci/scopes.mjs":
            'export const S = ["scripts/lib/shared.mjs"];',
        },
      ),
    ),
  ).toEqual([
    "tests/boundary/filesystem/shared.test.ts",
    "tests/boundary/filesystem/verifier.test.ts",
  ]);
  expect(
    selectedFiles(
      plan(["tests/fixtures/card.json"], {
        "tests/fixtures/card.json": '{"ok":true}',
        "tests/boundary/mcp/card.test.ts":
          'new URL("../../fixtures/card.json", import.meta.url);',
        "tests/boundary/mcp/unrelated.test.ts": 'import "../../../src/a.js";',
      }),
    ),
  ).toEqual(["tests/boundary/mcp/card.test.ts"]);
  expectFullPlan(
    plan(["tests/fixtures/unreferenced.bin"], {
      "tests/fixtures/unreferenced.bin": "raw",
      "tests/boundary/mcp/unrelated.test.ts": 'import "../../../src/a.js";',
    }),
    "Input is not traced to tests: tests/fixtures/unreferenced.bin",
  );
  for (const specifier of ["../lib/shared.mjs", "../lib/%73hared.mjs"])
    expectFullPlan(
      plan(["scripts/lib/shared.mjs"], {
        ...sources,
        "scripts/ci/scopes.mjs": `import "${specifier}";`,
      }),
      "Script consumer is not traced: scripts/ci/scopes.mjs uses scripts/lib/shared.mjs",
    );
  expectFullPlan(
    plan(["scripts/build.mjs"], sources),
    "Input is not traced to tests: scripts/build.mjs",
  );
});

it("selects static URL template consumers alongside quoted fixture URLs", () => {
  const fixture = "tests/fixtures/card.json";
  const direct = "tests/boundary/mcp/card.test.ts";
  const indirect = "tests/boundary/mcp/loader.test.ts";
  const result = plan([fixture], {
    [fixture]: "{}",
    [direct]: 'new URL("../../fixtures/card.json", import.meta.url);',
    [indirect]: 'import "../../fixtures/loader.js";',
    "tests/boundary/mcp/example.test.ts":
      'const example = "new URL(`../../fixtures/card.json`, base)";',
    "tests/boundary/mcp/comment.test.ts":
      "// new URL(`../../fixtures/card.json`, base)",
    "tests/boundary/mcp/dynamic.test.ts":
      "new URL(`../../fixtures/${name}`, base)",
    "tests/fixtures/loader.ts": "new URL(`./card.json`, import.meta.url);",
    "tests/boundary/mcp/unrelated.test.ts":
      "new URL(`../../fixtures/card.json` + suffix, import.meta.url);",
  });
  expect(selectedFiles(result)).toEqual([direct, indirect]);
});

it("traces module URL queries and fragments without trimming CommonJS filenames", () => {
  const fixture = "tests/fixtures/value.mjs";
  const direct = "tests/boundary/cli/direct.test.ts";
  const helper = "tests/boundary/cli/helper.test.ts";
  const query = "tests/boundary/cli/query.test.ts";
  const url = "tests/boundary/cli/url.test.ts";
  const common = "tests/boundary/cli/common.test.ts";
  const sources = {
    [fixture]: "export default 1;",
    [direct]: 'import "../../fixtures/value.mjs";',
    [helper]: 'import "../../fixtures/read.mjs";',
    "tests/fixtures/read.mjs": 'import.meta.resolve("./value.mjs#part");',
    [query]: 'import("../../fixtures/value.mjs?attempt=pass");',
    [url]: 'new URL("../../fixtures/value.mjs#part?query", import.meta.url);',
    "tests/boundary/cli/static.test.ts":
      'import value from "../../fixtures/value.mjs?raw";',
    "tests/boundary/cli/vitest.test.ts":
      'vi.importActual("../../fixtures/value.mjs?fresh");',
    [common]: 'import "../../fixtures/read.cjs";',
    "tests/fixtures/read.cjs":
      'require("./value.mjs#copy"); require.resolve("./value.mjs#copy");',
  };
  expect(selectedFiles(plan([fixture], sources))).toEqual([
    direct,
    helper,
    query,
    "tests/boundary/cli/static.test.ts",
    url,
    "tests/boundary/cli/vitest.test.ts",
  ]);
});

it("decodes module URL paths exactly once while keeping require paths literal", () => {
  const fixture = "tests/fixtures/value.mjs";
  const direct = "tests/boundary/cli/direct.test.ts";
  const encoded = "tests/boundary/cli/encoded.test.ts";
  const url = "tests/boundary/cli/url.test.ts";
  const sources = {
    [fixture]: "export default 1;",
    [direct]: 'import "../../fixtures/value.mjs";',
    [encoded]: 'import("../../fixtures/%76alue.mjs?fresh");',
    [url]: 'new URL("../../fixtures/%76alue.mjs#part", import.meta.url);',
    "tests/boundary/cli/twice.test.ts":
      'import "../../fixtures/%2576alue.mjs";',
    "tests/boundary/cli/malformed.test.ts": 'import "../../fixtures/%zz.mjs";',
    "tests/boundary/cli/common.test.ts": 'import "../../fixtures/read.cjs";',
    "tests/fixtures/read.cjs": 'require("./%76alue.mjs");',
  };
  expect(selectedFiles(plan([fixture], sources))).toEqual([
    direct,
    encoded,
    url,
  ]);
});

it("traces UTF-8 imports beside invalid escapes and literal percent names", () => {
  const decoded = "tests/fixtures/café.mjs";
  const literal = "tests/fixtures/caf%C3%A9.mjs";
  const direct = "tests/boundary/cli/direct.test.ts";
  const mixed = "tests/boundary/cli/mixed.test.ts";
  const common = "tests/boundary/cli/common.test.ts";
  const sources = {
    [decoded]: "",
    [literal]: "",
    [direct]:
      'import "./first.mjs"; import "../../fixtures/caf%C3%A9%2Emjs"; import "./last.mjs";',
    [mixed]: 'const data = "%FF"; import("../../fixtures/caf%C3%A9.mjs");',
    [common]: 'import "../../fixtures/read.cjs";',
    "tests/fixtures/read.cjs": 'require("./caf%C3%A9.mjs");',
  };
  expect(selectedFiles(plan([decoded], sources))).toEqual([direct, mixed]);
  expect(selectedFiles(plan([literal], sources))).toEqual([common]);
  expect(selectedFiles(plan([literal, decoded], sources))).toEqual([
    common,
    direct,
    mixed,
  ]);
});

it("adds possible fixture URL readers without using them as proof of coverage", () => {
  const fixture = "tests/fixtures/golden/archive/sample.xml";
  const exact = "tests/boundary/mcp/exact.test.ts";
  const dynamic = "tests/boundary/filesystem/golden.test.ts";
  const indirect = "tests/boundary/mcp/indirect.test.ts";
  const sources = {
    [fixture]: "",
    "tests/boundary/mcp/encoded.test.ts":
      "new URL(`../../fixtures/%67olden/${path}`, import.meta.url);",
    [dynamic]: "new URL(`../../fixtures/golden/${path}`, import.meta.url);",
    [indirect]: 'import "../../fixtures/golden/archive/read.js";',
    "tests/fixtures/golden/archive/read.ts":
      "new URL(`./${name}`, import.meta.url,);",
    "tests/boundary/mcp/sibling.test.ts":
      "new URL(`../../fixtures/gold/${name}`, import.meta.url);",
    "tests/boundary/mcp/example.test.ts":
      'const sample = "new URL(`../../fixtures/golden/${name}`, import.meta.url)";',
    "tests/boundary/mcp/other.test.ts":
      "new URL(`../../fixtures/golden/${name}`, other);",
  };
  expectFullPlan(
    plan([fixture], sources),
    `Input is not traced to tests: ${fixture}`,
  );
  expect(
    selectedFiles(
      plan([fixture], {
        ...sources,
        [exact]:
          'new URL("../../fixtures/golden/archive/sample.xml", import.meta.url);',
      }),
    ),
  ).toEqual([dynamic, "tests/boundary/mcp/encoded.test.ts", exact, indirect]);
});

it("keeps the full plan when fixture consumers exist only in examples", () => {
  const fixture = "tests/fixtures/card.json";
  const test = "tests/boundary/mcp/example.test.ts";
  for (const example of [
    '// new URL("../../fixtures/card.json", import.meta.url);',
    '/* import "../../fixtures/card.json"; */',
    "const sample = 'import data from \"../../fixtures/card.json\";';",
    "const sample = 'import(\"../../fixtures/card.json\");';",
  ]) {
    expectFullPlan(
      plan([fixture], { [fixture]: "{}", [test]: example }),
      `Input is not traced to tests: ${fixture}`,
    );
  }
});

it("keeps the full plan for quoted examples and dynamic fixture arguments", () => {
  const fixture = "tests/fixtures/card.json";
  const test = "tests/boundary/mcp/example.test.ts";
  const examples = [
    '// readFileSync("tests/fixtures/card.json");',
    "const example = 'readFileSync(\"tests/fixtures/card.json\");';",
    'new URL("../../fixtures/card.json" + suffix, import.meta.url);',
    'vi.doMock("../../fixtures/card.json" + suffix);',
  ];
  for (const source of examples)
    expectFullPlan(
      plan([fixture], { [fixture]: "{}", [test]: source }),
      "Input is not traced to tests: tests/fixtures/card.json",
    );
});

it("requires the complete fixture path on direct and transitive consumer edges", () => {
  const fixture = "tests/fixtures/card.json";
  const helper = "tests/fixtures/loadCard.ts";
  const direct = "tests/boundary/filesystem/card.test.ts";
  const indirect = "tests/boundary/filesystem/helper.test.ts";
  const reference = (path: string) => `readFileSync(${JSON.stringify(path)});`;
  const sources = {
    [fixture]: "{}",
    [direct]: reference(`${fixture}.txt`),
    [helper]: reference(`${fixture} (v2).json`),
    [indirect]: 'import "../../fixtures/loadCard.js";',
  };
  expectFullPlan(
    plan([fixture], sources),
    `Input is not traced to tests: ${fixture}`,
  );
  for (const consumer of [direct, helper]) {
    expect(
      selectedFiles(
        plan([fixture], { ...sources, [consumer]: reference(fixture) }),
      ),
    ).toEqual([direct, indirect]);
  }
});

it("traces a fixture required by a CommonJS helper alongside direct consumers", () => {
  const fixture = "tests/fixtures/value.json";
  const direct = "tests/boundary/mcp/direct.test.ts";
  const indirect = "tests/boundary/mcp/loader.test.ts";
  const sources = {
    [fixture]: "{}",
    [direct]: 'new URL("../../fixtures/value.json", import.meta.url);',
    [indirect]: 'import loader from "../../fixtures/loader.cjs";',
    "tests/fixtures/loader.cjs": 'module.exports = require("./value.json");',
    "tests/boundary/mcp/example.test.ts": 'import "../../fixtures/sample.cjs";',
    "tests/fixtures/sample.cjs": [
      '// require("./value.json")',
      'other.require("./value.json");',
      'other?.require("./value.json");',
      'require("./value.json" + suffix);',
    ].join("\n"),
  };
  expect(selectedFiles(plan([fixture], sources))).toEqual([direct, indirect]);
});

it("traces JavaScript fixture modules transitively through JS and TS helpers", () => {
  const sources = {
    "tests/fixtures/fakeHopperReplies.mjs":
      "export const fakeHopperReply = () => ({});",
    "tests/fixtures/fakeHopper.mjs":
      'import { fakeHopperReply } from "./fakeHopperReplies.mjs"; export { fakeHopperReply };',
    "tests/boundary/providers/hopper/hopperClient.fixture.ts":
      'export const bridge = new URL("../../../fixtures/fakeHopper.mjs", import.meta.url);',
    "tests/boundary/providers/hopper/fakeHopperReplyContracts.test.ts":
      'import { fakeHopperReply } from "../../../fixtures/fakeHopperReplies.mjs"; void fakeHopperReply;',
    "tests/boundary/providers/hopper/hopperSocket.test.ts":
      'import { bridge } from "./hopperClient.fixture.js"; void bridge;',
    "tests/acceptance/providers/hopperStartupRecovery.test.ts":
      'const path = "tests/fixtures/fakeHopper.mjs"; void path;',
    "src/unrelated.test.ts": "",
  };
  expect(plan(["tests/fixtures/fakeHopperReplies.mjs"], sources)).toMatchObject(
    {
      mode: "selected",
      files: [
        "tests/acceptance/providers/hopperStartupRecovery.test.ts",
        "tests/boundary/providers/hopper/fakeHopperReplyContracts.test.ts",
        "tests/boundary/providers/hopper/hopperSocket.test.ts",
      ],
    },
  );
});

it("parses only well-formed plans and derives the selected shard count", () => {
  const selected = {
    version: 3,
    mode: "selected",
    reason: "Affected tests: 2 changed",
    files: ["src/a.test.ts", "tests/b.test.ts"],
    shards: 2,
  };
  expect(
    testShards("fast", parseTestSelection(JSON.stringify(selected))),
  ).toEqual(["1/2", "2/2"]);
  const maxSelectedFiles = Object.fromEntries(
    Array.from({ length: 400 }, (_, i) => [
      `src/feature-${String(i)}.test.ts`,
      "",
    ]),
  );
  expect(plan(Object.keys(maxSelectedFiles), maxSelectedFiles)).toMatchObject({
    mode: "selected",
    shards: 8,
  });
  const overCapFiles = {
    ...maxSelectedFiles,
    "src/feature-400.test.ts": "",
  };
  expect(plan(Object.keys(overCapFiles), overCapFiles)).toMatchObject({
    mode: "full",
    reason: "401 affected test files exceed the 400-file selection cap",
    shadowFiles: Object.keys(overCapFiles).sort(),
  });
  for (const count of [600, 601]) {
    const paths = Array.from(
      { length: count },
      (_, i) => `src/feature-${String(i)}.test.ts`,
    );
    const result = plan(
      paths,
      Object.fromEntries(paths.map((path) => [path, ""])),
    );
    expect(result.mode).toBe("full");
    expect("shadowFiles" in result).toBe(count === 600);
  }
  const unknown = { ...overCapFiles, "tests/no-owner/extra.test.ts": "" };
  expect(plan(Object.keys(unknown), unknown)).not.toHaveProperty("shadowFiles");
  const full = { version: 3, mode: "full", reason: "Shared" };
  expect(testShards("fast", parseTestSelection(full))).toHaveLength(10);
  expect(testShards("full", parseTestSelection(full))).toHaveLength(12);
  for (const value of [
    "",
    "null",
    { ...selected, version: 2 },
    { ...selected, mode: "candidate" },
    { ...selected, files: [] },
    { ...selected, files: ["src/a.ts"] },
    { ...selected, files: ["/abs/a.test.ts"] },
    { ...selected, files: ["src/a.test.ts", "src/a.test.ts"] },
    { ...selected, shards: 3 },
    { ...selected, shards: 0 },
    {
      ...selected,
      files: Array.from({ length: 9 }, (_, i) => `src/${i}.test.ts`),
      shards: 9,
    },
    { ...full, shards: 1 },
  ])
    expect(() => parseTestSelection(value)).toThrow(
      /Invalid portable test selection plan|JSON/u,
    );
});

it.each(Object.values(SELECTION_TEST_FIXTURES))(
  "selects the parent suite when its nested test changes in %s",
  (path) => {
    const parent = "tests/evaluation/ciTestSelection.test.ts";
    const sources = {
      [path]: "",
      [parent]: "",
      "tests/evaluation/other.test.ts": "",
    };
    expect(selectedFiles(plan([path], sources))).toEqual([parent, path]);
  },
);

it("runs only a shard the plan defines", async () => {
  const environment = selectedEnvironment(
    1,
    SELECTION_TEST_FIXTURES.curated,
    SELECTION_TEST_FIXTURES.shared,
  );
  for (const [shard, selection, diagnostic] of [
    [
      "1/2",
      environment.CI_TEST_SELECTION,
      "No selected test group 1/2 in this plan",
    ],
    [
      "1/1",
      JSON.stringify({ version: 3, mode: "full", reason: "x" }),
      "No selected test group 1/1 in this plan",
    ],
    ["1/1", "", "Unexpected end of JSON input"],
  ] as const)
    await expect(
      execute(process.execPath, [group, "selected", shard], {
        env: { ...environment, CI_TEST_SELECTION: selection },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(diagnostic),
    });
  await expect(
    execute(process.execPath, [group, "selected", "1/1", "--shard=1/2"], {
      env: environment,
    }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("already sharded"),
  });
});

it.each([
  ["-t", "one case"],
  ["-tX", "unused value"],
  ["--testNamePattern=one case"],
  ["--testNamePattern.only=one case"],
  ["--test-name-pattern", "one case"],
  ["--tagsFilter=long-running"],
  ["--tags-filter", "long-running"],
])("rejects a case filter in a selected shard: %j", async (...filter) => {
  await expect(
    execute(process.execPath, [group, "selected", "1/1", ...filter], {
      env: selectedEnvironment(1, SELECTION_TEST_FIXTURES.curated),
    }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Selected test groups cannot filter cases by name or tag",
    ),
  });
});

it("runs the exact union of curated and affected Windows files once", async () => {
  const { curated, shared, affected } = SELECTION_TEST_FIXTURES;
  const root = await createTestTempDirectory("rea-windows-selection-");
  const report = join(root, "union.json");
  await execute(
    process.execPath,
    [
      exactRunner,
      "ci-windows-curated",
      "--reporter=json",
      `--outputFile.json=${report}`,
      curated,
      shared,
    ],
    {
      env: {
        ...process.env,
        CI_CURATED_WINDOWS_SELECTION: selectedPlan(1, shared, affected),
      },
    },
  );
  const result = JSON.parse(await readFile(report, "utf8")) as {
    testResults: { name: string }[];
  };
  expect(result).toMatchObject({ numPendingTests: 0, numFailedTests: 0 });
  expect(
    result.testResults.map(({ name }) => resolve(name)).toSorted(),
  ).toEqual(
    [curated, shared, affected].map((path) => resolve(path)).toSorted(),
  );
});

it("runs each selected file on one shard and still permits developer case filters", async () => {
  const file = SELECTION_TEST_FIXTURES.curated;
  const files = [file, SELECTION_TEST_FIXTURES.shared];
  const root = await createTestTempDirectory("rea-selected-cases-");
  const passedByFile = new Map<string, number>();
  for (const index of [1, 2]) {
    const report = join(root, `selected-${index}.json`);
    await execute(
      process.execPath,
      [
        group,
        "selected",
        `${index}/2`,
        "--reporter=json",
        `--outputFile.json=${report}`,
      ],
      { env: selectedEnvironment(2, ...files) },
    );
    const selected = JSON.parse(await readFile(report, "utf8")) as {
      numPassedTests: number;
      testResults: { name: string }[];
    };
    expect(selected).toMatchObject({ numPendingTests: 0, numFailedTests: 0 });
    expect(selected.testResults).toHaveLength(1);
    for (const { name } of selected.testResults)
      passedByFile.set(resolve(name), selected.numPassedTests);
  }
  expect([...passedByFile.keys()].toSorted()).toEqual(
    files.map((path) => resolve(path)).toSorted(),
  );
  const selectedCases = passedByFile.get(resolve(file))!;
  expect(selectedCases).toBeGreaterThan(1);

  const devReport = join(root, "developer.json");
  await execute(process.execPath, [
    exactRunner,
    "run",
    "-t",
    "counts an unmarked slice",
    "--tagsFilter=!long-running",
    "--reporter=json",
    `--outputFile.json=${devReport}`,
    file,
  ]);
  const dev: unknown = JSON.parse(await readFile(devReport, "utf8"));
  expect(dev).toMatchObject({
    numPassedTests: 1,
    numPendingTests: selectedCases - 1,
  });
});

it.each(["", ","])(
  "keeps consumers that resolve fixture paths through ESM and CommonJS helpers (%j)",
  (trailingComma) => {
    const fixture = "tests/fixtures/value.json";
    const direct = "tests/boundary/mcp/direct.test.ts";
    const esm = "tests/boundary/mcp/esm.test.ts";
    const loader = "tests/boundary/mcp/loader.test.ts";
    const sources = {
      [fixture]: "{}",
      [direct]: 'new URL("../../fixtures/value.json", import.meta.url);',
      [esm]: 'import "../../fixtures/read.mjs";',
      "tests/fixtures/read.mjs": `export const file = import.meta.resolve("./value.json"${trailingComma});`,
      [loader]: 'import "../../fixtures/read.cjs";',
      "tests/fixtures/read.cjs": `module.exports = require.resolve("./value.json"${trailingComma});`,
      "tests/boundary/mcp/example.test.ts":
        'import "../../fixtures/sample.cjs";',
      "tests/fixtures/sample.cjs": [
        '// require.resolve("./value.json")',
        'other.require.resolve("./value.json");',
        'other.meta.resolve("./value.json");',
        'require.resolve("./value.json" + suffix);',
      ].join("\n"),
    };
    expect(selectedFiles(plan([fixture], sources))).toEqual([
      direct,
      esm,
      loader,
    ]);
  },
);

it.each([
  [
    "CommonJS",
    "read.cjs",
    'module.exports = require.resolve("./value.json", { paths: [__dirname + "/alternate"] });',
  ],
  [
    "ESM",
    "read.mjs",
    'export const file = import.meta.resolve("./value.json", new URL("./alternate/read.mjs", import.meta.url));',
  ],
])(
  "keeps the full plan for %s resolver calls with an extra argument",
  (_, name, source) => {
    const fixture = "tests/fixtures/value.json";
    const sources = {
      [fixture]: "{}",
      "tests/fixtures/alternate/value.json": "{}",
      [`tests/fixtures/${name}`]: source,
      "tests/boundary/mcp/lookup.test.ts": `import "../../fixtures/${name}";`,
    };
    expectFullPlan(
      plan([fixture], sources),
      `Input is not traced to tests: ${fixture}`,
    );
  },
);

it("traces Vitest unmock calls alongside direct module importers", () => {
  const changed = "src/domain/Value.ts";
  const direct = "src/domain/Value.test.ts";
  const delayed = "tests/boundary/cli/delayed.test.ts";
  const hoisted = "tests/boundary/cli/hoisted.test.ts";
  const sources = {
    [changed]: "",
    [direct]: 'import "./Value.js";',
    [delayed]: 'vi.doUnmock("../../../src/domain/Value.js");',
    [hoisted]: 'vi.unmock("../../../src/domain/Value.js");',
    "tests/boundary/cli/other.test.ts":
      'other.unmock("../../../src/domain/Value.js");',
  };
  expect(selectedFiles(plan([changed], sources))).toEqual([
    direct,
    delayed,
    hoisted,
  ]);
});

it("adds fixture URL readers with a static extension after interpolation", () => {
  const fixture = "tests/fixtures/cards/item.json";
  const exact = "tests/boundary/cli/exact.test.ts";
  const dynamic = "tests/boundary/cli/dynamic.test.ts";
  const sources = {
    [fixture]: "{}",
    [dynamic]: "new URL(`../../fixtures/cards/${name}.json`, import.meta.url);",
    "tests/boundary/cli/other.test.ts":
      "new URL(`../../fixtures/other/${name}.json`, import.meta.url);",
  };
  expectFullPlan(
    plan([fixture], sources),
    `Input is not traced to tests: ${fixture}`,
  );
  expect(
    selectedFiles(
      plan([fixture], {
        ...sources,
        [exact]: 'new URL("../../fixtures/cards/item.json", import.meta.url);',
      }),
    ),
  ).toEqual([dynamic, exact]);
});

it("traces filename-only module-relative fixture URLs in adjacent helpers", () => {
  const fixture = "tests/fixtures/cards/item.json";
  const direct = "tests/boundary/cli/direct.test.ts";
  const filename = "tests/boundary/cli/filename.test.ts";
  const template = "tests/boundary/cli/template.test.ts";
  const wrongBase = "tests/boundary/cli/wrong-base.test.ts";
  const sources = {
    [fixture]: "{}",
    [direct]: 'new URL("../../fixtures/cards/item.json", import.meta.url);',
    [filename]: 'import "../../fixtures/cards/filename.js";',
    "tests/fixtures/cards/filename.ts":
      'new URL("item.json", import.meta.url);',
    [template]: 'import "../../fixtures/cards/template.js";',
    "tests/fixtures/cards/template.ts":
      "new URL(`${name}.json`, import.meta.url);",
    [wrongBase]: 'import "../../fixtures/cards/wrong-base.js";',
    "tests/fixtures/cards/wrong-base.ts":
      'new URL("item.json", base); import "item.json";',
  };
  expect(selectedFiles(plan([fixture], sources))).toEqual([
    direct,
    filename,
    template,
  ]);
});

it("resolves bare relative fixture URLs only against the module URL", () => {
  const fixture = "tests/fixtures/cards/item.json";
  const direct = "tests/boundary/cli/direct.test.ts";
  const indirect = "tests/boundary/cli/indirect.test.ts";
  const sources = {
    [fixture]: "{}",
    [direct]: 'new URL("../../fixtures/cards/item.json", import.meta.url);',
    [indirect]: 'import "../../fixtures/read.js";',
    "tests/fixtures/read.ts": 'new URL("cards/item.json", import.meta.url);',
    "tests/boundary/cli/other.test.ts": 'import "../../fixtures/other.js";',
    "tests/fixtures/other.ts":
      'new URL("cards/item.json", base); import "cards/item.json";',
  };
  expect(selectedFiles(plan([fixture], sources))).toEqual([direct, indirect]);
});
