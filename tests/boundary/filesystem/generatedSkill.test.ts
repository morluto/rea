import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

import {
  assertPackagedSkillAligned,
  assertPackagedSkillRecoveryPinned,
} from "../../../scripts/lib/packaged-skill.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { copyScriptsWithImports } from "../../support/scriptImportClosure.js";

const exec = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
const authored =
  '---\nname: reverse-engineer-anything\ndescription: Inspect programs.\nmetadata:\n  version: "33"\n---\n\n# Instructions\n\nInspect the caller-selected artifact.\n';

async function fixture(eol = "\n") {
  const root = await createTestTempDirectory("rea-generated-skill-");
  await copyScriptsWithImports(["scripts/generate-skill-metadata.mjs"], root);
  await mkdir(join(root, "node_modules"));
  await symlink(
    join(repositoryRoot, "node_modules/yaml"),
    join(root, "node_modules/yaml"),
    "junction",
  );
  const sourceRoot = join(root, ".agents/skills/reverse-engineer-anything");
  const outputRoot = join(root, "skills/reverse-engineer-anything");
  await mkdir(join(sourceRoot, "references"), { recursive: true });
  const catalog = join(root, "dist/contracts/catalog");
  await mkdir(catalog, { recursive: true });
  await copyFile(
    join(repositoryRoot, "dist/contracts/catalog/defaultCatalogIdentity.js"),
    join(catalog, "defaultCatalogIdentity.js"),
  );
  await writeFile(
    join(catalog, "catalogIdentity.js"),
    'throw new Error("Unexpected live catalog import");\n',
  );
  await writeFile(join(root, "package.json"), '{"type":"module"}\n');
  await writeFile(
    join(root, "dist/identity.js"),
    'export const PRODUCT_IDENTITY = { packageSpecifier: "rea-agents@latest", registrationPackageSpecifier: "rea-agents@6.2.0" };\n',
  );
  await writeFile(join(sourceRoot, "SKILL.md"), authored.replaceAll("\n", eol));
  await writeFile(
    join(sourceRoot, "references/guide.md"),
    `# Guide${eol}Preserve evidence.${eol}`,
  );
  const identity = async (count: number, digest: string) =>
    writeFile(
      join(catalog, "recordedCatalogDigests.js"),
      `export const RECORDED_DEFAULT_CATALOG_IDENTITY = ${JSON.stringify({ counts: { mcp_tools: count }, digests: { combined_sha256: digest } })};\n`,
    );
  const liveCount = (count: number) =>
    writeFile(
      join(catalog, "../toolContracts.js"),
      `export const TOOL_CONTRACTS = Array(${count});\n`,
    );
  await identity(139, "a".repeat(64));
  await liveCount(139);
  const generate = (...args: string[]) =>
    exec(
      process.execPath,
      [join(root, "scripts/generate-skill-metadata.mjs"), ...args],
      { cwd: root },
    );
  return { sourceRoot, outputRoot, catalog, identity, liveCount, generate };
}

it("rejects a matching skill and recording when the live tool count differs", async () => {
  const f = await fixture();
  await rm(join(f.catalog, "../toolContracts.js"));
  await f.generate();
  await f.liveCount(140);
  await expect(f.generate("--check")).rejects.toMatchObject({
    stderr: expect.stringContaining("recorded and live tool counts differ"),
  });
});

it("uses the live tool count when no default identity was recorded", async () => {
  const f = await fixture();
  await writeFile(
    join(f.catalog, "recordedCatalogDigests.js"),
    "export const RECORDED_DEFAULT_CATALOG_IDENTITY = undefined;\n",
  );
  await writeFile(
    join(f.catalog, "catalogIdentity.js"),
    "export const DEFAULT_CATALOG_IDENTITY = { counts: { mcp_tools: 141 } };\n",
  );
  await f.generate();
  expect(await readFile(join(f.outputRoot, "SKILL.md"), "utf8")).toContain(
    "tool_count: 141",
  );
});

it.each(["\n", "\r\n"])(
  "generates revision-specific metadata without rewriting authored instructions (%j)",
  async (eol) => {
    const f = await fixture(eol);
    await f.generate();
    const first = await readFile(join(f.outputRoot, "SKILL.md"), "utf8");
    expect(first).not.toContain("catalog_digest:");
    expect(first).toContain("tool_count: 139");
    expect(
      first.replace(/^ {2}(?:tool_count|catalog_digest):[^\n]*\n/gmu, ""),
    ).toBe(authored);
    expect(
      await readFile(join(f.outputRoot, "references/guide.md"), "utf8"),
    ).toBe("# Guide\nPreserve evidence.\n");
    await f.identity(139, "b".repeat(64));
    await f.generate();
    expect(await readFile(join(f.outputRoot, "SKILL.md"), "utf8")).toBe(first);
    await f.identity(140, "b".repeat(64));
    await f.liveCount(140);
    await expect(f.generate("--check")).rejects.toMatchObject({
      stderr: expect.stringContaining("missing or stale"),
    });
    await f.generate();
    expect(await readFile(join(f.outputRoot, "SKILL.md"), "utf8")).toContain(
      "tool_count: 140",
    );
    expect(await readFile(join(f.sourceRoot, "SKILL.md"), "utf8")).toBe(
      authored.replaceAll("\n", eol),
    );
    expect(
      await readFile(join(f.sourceRoot, "references/guide.md"), "utf8"),
    ).toBe(`# Guide${eol}Preserve evidence.${eol}`);
    const checked = await f.generate("--check");
    expect(
      checked.stderr.replace(
        /^\(node:\d+\) ExperimentalWarning: stripTypeScriptTypes is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n$/u,
        "",
      ),
    ).toBe("");
  },
);

it("keeps the setup update command current and pins recovery on the same line", async () => {
  const f = await fixture();
  const update = "`npx rea-agents@latest setup`";
  const instructions = [
    update + " then `npx -y rea-agents@latest`.",
    "`npx rea-agents@latest setup-file`; " + update,
    "`npx rea-agents@latest setup --help`",
  ].join("\n");
  await writeFile(
    join(f.sourceRoot, "SKILL.md"),
    authored + instructions + "\n",
  );
  await f.generate();
  const output = join(f.outputRoot, "SKILL.md");
  const generated = await readFile(output, "utf8");
  expect(generated).toContain(
    [
      update + " then `npx -y rea-agents@6.2.0`.",
      "`npx rea-agents@6.2.0 setup-file`; " + update,
      "`npx rea-agents@6.2.0 setup --help`",
    ].join("\n"),
  );
  await f.generate("--check");
  await writeFile(
    output,
    generated.replace("rea-agents@6.2.0", "rea-agents@latest"),
  );
  await expect(f.generate("--check")).rejects.toMatchObject({
    stderr: expect.stringContaining("missing or stale"),
  });
});

it("requires the installed skill to match a valid verified tool count", () => {
  const doctor = (installed_tool_count: number | undefined) => ({
    status: 0,
    stdout: JSON.stringify({
      healthy: true,
      identity: { skill: { state: "aligned", installed_tool_count } },
    }),
  });
  const failure = "packaged doctor did not report the upgraded skill aligned";
  assertPackagedSkillAligned(doctor(3), 3);
  expect(() => assertPackagedSkillAligned(doctor(2), 3)).toThrow(failure);
  expect(() => assertPackagedSkillAligned(doctor(undefined), 3)).toThrow(
    failure,
  );
  for (const count of [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    expect(() => assertPackagedSkillAligned(doctor(count), count)).toThrow(
      failure,
    );
});

const updateCommand = "`npx rea-agents@latest setup`";
const pinnedRecovery = "`npx -y rea-agents@6.2.0`";

it("accepts the setup update command with pinned recovery in the package verifier", () => {
  expect(() =>
    assertPackagedSkillRecoveryPinned(
      updateCommand + " then " + pinnedRecovery,
      "rea-agents@latest",
      "rea-agents@6.2.0",
    ),
  ).not.toThrow();
});

it.each([
  ["unpinned recovery", pinnedRecovery + " or `npx -y rea-agents@latest`"],
  [
    "latest setup with extra arguments",
    pinnedRecovery + " or `npx rea-agents@latest setup --help`",
  ],
  ["a missing recovery pin", updateCommand],
])("rejects %s in the package verifier", (_case, contents) => {
  expect(() =>
    assertPackagedSkillRecoveryPinned(
      contents,
      "rea-agents@latest",
      "rea-agents@6.2.0",
    ),
  ).toThrow(
    "Packaged plugin skill recovery is not pinned to the shipped runtime",
  );
});

it("rejects missing, stale, and extra packaged references and removes deleted source files on rebuild", async () => {
  const f = await fixture();
  await f.generate();
  const guide = join(f.outputRoot, "references/guide.md");
  await rm(guide);
  await expect(f.generate("--check")).rejects.toMatchObject({
    stderr: expect.stringContaining("guide.md is missing or stale"),
  });
  await f.generate();
  await writeFile(guide, "modified reference\n");
  await expect(f.generate("--check")).rejects.toMatchObject({
    stderr: expect.stringContaining("guide.md is missing or stale"),
  });
  await f.generate();
  await writeFile(
    join(f.outputRoot, "references/removed.md"),
    "obsolete instructions\n",
  );
  await expect(f.generate("--check")).rejects.toMatchObject({
    stderr: expect.stringContaining("file inventory drifted"),
  });
  await rm(join(f.sourceRoot, "references/guide.md"));
  await f.generate();
  await expect(readFile(guide)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(
    readFile(join(f.outputRoot, "references/removed.md")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await f.generate("--check");
});

it("pins authored `@latest` commands to the packaged version", async () => {
  const f = await fixture();
  await writeFile(
    join(f.sourceRoot, "SKILL.md"),
    authored.replace(
      "Inspect the caller-selected artifact.",
      "Run `npx -y rea-agents@latest doctor --json` first.",
    ),
  );
  await f.generate();
  const generated = await readFile(join(f.outputRoot, "SKILL.md"), "utf8");
  expect(generated).toContain("npx -y rea-agents@6.2.0 doctor --json");
  expect(generated).not.toContain("rea-agents@latest");
  await f.generate("--check");
});

it("rejects catalog-dependent metadata in the authored source", async () => {
  const f = await fixture();
  await writeFile(
    join(f.sourceRoot, "SKILL.md"),
    authored.replace('  version: "33"', '  version: "33"\n  tool_count: 139'),
  );
  await expect(f.generate()).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Catalog metadata belongs in the generated skill",
    ),
  });
});

it("generates metadata from quoted frontmatter while preserving body metadata examples", async () => {
  const f = await fixture();
  const body =
    '\n# Instructions\n\n```yaml\nmetadata:\n  version: "body-only"\n  tool_count: 99\n  catalog_digest: example\n```\n';
  await writeFile(
    join(f.sourceRoot, "SKILL.md"),
    "---\nname: reverse-engineer-anything\ndescription: Inspect programs.\nmetadata:\n  version: '33'\n---\n" +
      body,
  );
  await f.generate();
  const generated = await readFile(join(f.outputRoot, "SKILL.md"), "utf8");
  expect(generated.endsWith(body)).toBe(true);
  expect(generated).toContain("version: '33'");
  expect(generated).toContain("tool_count: 139");
});

it("rejects body-only versions instead of generating metadata inside examples", async () => {
  const f = await fixture();
  await writeFile(
    join(f.sourceRoot, "SKILL.md"),
    '---\nname: reverse-engineer-anything\ndescription: Inspect programs.\n---\n\n```yaml\nmetadata:\n  version: "body-only"\n```\n',
  );
  await expect(f.generate()).rejects.toMatchObject({
    stderr: expect.stringContaining("Missing authored skill version"),
  });
});
