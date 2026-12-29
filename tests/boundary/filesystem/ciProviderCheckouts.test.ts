import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import { sparseCheckoutFiles, workflowGit } from "../../support/workflowGit.js";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";

const workflow = z.object({
  jobs: z.record(z.string(), z.object({ steps: stepsSchema })),
});

it("keeps package, build and fixture inputs for runtime verifier checkouts", async () => {
  const source = new Set<string>();
  const packaged = new Set<string>();
  for (const [rules, file, job = file] of [
    [source, "ghidra-bridge-sources"],
    [packaged, "real-agentenv"],
    [source, "real-apk-signature"],
    [source, "real-binary-layout"],
    [source, "real-browser"],
    [source, "real-cutter", "cutter-upstream"],
    [packaged, "real-ghidra-windows", "verify"],
    [source, "real-go-binary"],
    [packaged, "real-hopper", "verify"],
    [packaged, "real-hopper-linux", "clean-setup"],
    [packaged, "real-hopper-linux", "verify"],
    [source, "real-javascript-recovery"],
    [packaged, "real-recorded-crash"],
    [source, "real-web-network-captures"],
    [source, "real-web-runtime"],
    [source, "real-web-source-map"],
  ] as const) {
    const { jobs } = workflow.parse(await readWorkflow(`${file}.yml`));
    const steps = jobs[job]!.steps;
    const checkouts = steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkouts, job).toHaveLength(1);
    const options = checkouts[0]!.with;
    expect(options?.["sparse-checkout-cone-mode"], job).toBe(false);
    rules.add(z.string().parse(options?.["sparse-checkout"]));
  }
  expect(source.size).toBe(1);
  expect(packaged.size).toBe(1);

  const { files } = z
    .object({ files: z.array(z.string()).min(1) })
    .parse(JSON.parse(await readFile("package.json", "utf8")));
  const tracked = await workflowGit(process.cwd(), [
    "ls-files",
    "-z",
    "--",
    ...files,
    ".github/actions",
    "patches",
  ]);
  const inputs = new Set([
    ...tracked.split("\0").filter(Boolean),
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    ".npmrc",
    ".nvmrc",
    "LICENSE",
    "README.md",
    "package.json",
    "package-lock.json",
    "scripts/ci/npm-toolchain-integrity.json",
    "scripts/fixtures/javascript-recovery/package-lock.json",
    "scripts/fixtures/web-source-map-toolchain/package-lock.json",
    "src/main.ts",
    "tests/conformance/c/arm.c",
    "tests/conformance/ghidra/fixture-toolchain.mjs",
    "tests/conformance/ghidra/loader-relocation.c",
    "tests/conformance/napi/fixture.c",
    "tests/conformance/objc/fixture.m",
    "tests/conformance/swift/fixture.swift",
    "tests/fixtures/historicalHar.ts",
    "tsconfig.build.json",
    "turbo.json",
    ".github/workflows/ci.yml",
    "website/README.md",
  ]);
  const unrelated = [
    "CHANGELOG.md",
    "docs/releases/notes.json",
    "scripts/lint/bindings.mjs",
    "scripts/test-website.py",
    "scripts/verify/advertised-schemas/tools/example.json",
    "scripts/verify/architecture-guards.mjs",
    "src/domain/desktop/zipArchive.fixture.ts",
    "src/domain/unrelated.test.ts",
    "tests/acceptance/unrelated.test.ts",
    "tests/conformance/ghidra/unrelated.test.ts",
    "tests/fixtures/unrelated.ts",
    "tests/support/unrelated.ts",
    "website/worker.mjs",
  ];
  const publication = [
    ".cursor-plugin/",
    ".github/workflows/",
    "assets/",
    "licenses/",
    "website/",
  ];
  const sourceInputs = [...inputs].filter(
    (path) => !publication.some((prefix) => path.startsWith(prefix)),
  );
  const javascript = "scripts/verify/javascript/recovery.mjs";
  for (const [rules, required, entry, excluded] of [
    [
      source,
      sourceInputs,
      javascript,
      "scripts/verify/recorded-crash/public.mjs",
    ],
    [packaged, inputs, "scripts/verify-recorded-crash.mjs", javascript],
  ] as const) {
    const scripts = await scriptImportClosure([
      "scripts/ci/install-npm-toolchain.mjs",
      "scripts/ci/portable-build-cache.mjs",
      "scripts/prepare.mjs",
      "scripts/verify-browser-runtime.mjs",
      "scripts/verify-real-browser.mjs",
      "scripts/verify/managed/conformance.mjs",
      entry,
    ]);
    const root = await createTestTempDirectory("rea-provider-checkout-");
    const paths = new Set([...inputs, ...scripts, ...unrelated, excluded]);
    const selected = await sparseCheckoutFiles(root, [...rules][0]!, [
      ...paths,
    ]);
    const expected = new Set([...required, ...scripts]);
    expect(selected).toEqual([...expected].toSorted());
  }
});
