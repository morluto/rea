import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../fixtures/temporaryDirectory.js";

import { processTest } from "../../support/process/processFixture.js";
import {
  providerCatalog,
  toolFamilyCatalog,
} from "../../../scripts/lib/catalog-builders.mjs";
import { BYTE_ENTROPY_PROVIDER } from "../../../src/domain/investigationProviders.js";
import { SUPPORTED_CLIENT_DEFINITIONS } from "../../../src/application/SupportedClients.js";
import { CLI_COMMAND_NAMES } from "../../../src/contracts/catalog/catalogIdentity.js";
import { createCli } from "../../../src/cli.js";
import { cliCommands } from "../../../src/cli/commandRegistry.js";
import { FRIDA_PROVIDER_IDENTITY } from "../../../src/frida/FridaProviderIdentity.js";
import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { compareBrowserScenariosInputSchema } from "../../../src/domain/browserScenarioDiffValues.js";
import {
  HOPPER_OPERATIONS,
  HOPPER_PROVIDER_IDENTITY,
} from "../../../src/hopper/HopperProviderMetadata.js";
import {
  GHIDRA_PROVIDER_IDENTITY,
  GHIDRA_OPERATIONS,
} from "../../../src/ghidra/GhidraProviderMetadata.js";
import { OBJDUMP_PROVIDER_IDENTITY } from "../../../src/objdump/ObjdumpProviderIdentity.js";
import { RIZIN_PROVIDER_IDENTITY } from "../../../src/rizin/RizinProviderIdentity.js";
import { GDB_PROVIDER_IDENTITY } from "../../../src/gdb/GdbProviderIdentity.js";
import { PWNTOOLS_PROVIDER_IDENTITY } from "../../../src/native/pwntools/PwntoolsProviderIdentity.js";
import {
  documentationFactIssues,
  skillReferenceIssues,
} from "../../../scripts/lib/docs-facts.mjs";
import { ensureGeneratedFile } from "../../../scripts/lib/generated-file.mjs";
import {
  createCliInventory,
  cliCommandDescriptionIssues,
  cliCommandOptionNames,
} from "../../../scripts/lib/catalog-cli.mjs";
import {
  createProductCatalog,
  serializeProductCatalog,
} from "../../../scripts/lib/product-catalog.mjs";

const root = fileURLToPath(new URL("../../..", import.meta.url));

describe("canonical product catalog", () => {
  it("orders catalog identifiers by code unit across inventories", () => {
    const names = ["alpha_1", "alpha0"];
    const expected = ["alpha0", "alpha_1"];
    const contracts = names.map((name) => ({ name }));
    const entries = names.map((name) => ({
      name,
      source: { kind: "host" as const },
      operations: [],
      definition: {
        run: () => {
          throw new Error("Unexpected command execution");
        },
      },
    }));
    const toolContracts = {
      TOOL_CONTRACTS: contracts,
      TOOL_CONTRACT_GROUPS: {},
    };
    const tools = toolFamilyCatalog({
      toolContracts,
      toolFamilies: {
        TOOL_FAMILY_DEFINITIONS: [
          { id: "example", surface: "example", contracts },
        ],
      },
      catalogIdentity: {
        DEFAULT_CATALOG_IDENTITY: { counts: { mcp_tools: contracts.length } },
      },
    });
    const providers = names.map((id) => ({
      identity: { id, name: id, version: null },
      operations: names,
    }));
    const catalog = providerCatalog({
      toolContracts,
      capabilityDeclarations: {
        CAPABILITY_DECLARATIONS: { example: { providers } },
      },
    });
    expect({
      commands: createCliInventory(entries).primary,
      tools: tools.families[0]?.tools,
      providers: catalog.map(({ id }) => id),
      capabilities: catalog[0]?.capabilities,
    }).toEqual({
      commands: expected,
      tools: expected,
      providers: expected,
      capabilities: expected,
    });
  });

  processTest(
    "checks the generated product catalog with LC_ALL set to lt_LT.UTF-8",
    async ({ processes }) => {
      const result = await processes.run(
        process.execPath,
        ["scripts/generate-product-catalog.mjs", "--check"],
        {
          cwd: root,
          env: { ...process.env, LC_ALL: "lt_LT.UTF-8", LANG: "lt_LT.UTF-8" },
        },
      );
      expect(result.exitCode, result.stderr).toBe(0);
    },
  );

  it("admits documented browser scenarios and normalization policies through their contracts", async () => {
    const guide = await readFile(
      join(root, "docs/guides/web/browser-scenario-contract.md"),
      "utf8",
    );
    const sections = guide.split(/(?=^## )/mu);
    const comparison = sections.find((section) =>
      /^## Scenario comparison\r?$/mu.test(section),
    );
    if (comparison === undefined)
      throw new Error("Missing browser scenario comparison documentation");
    const readExamples = (section: string): unknown[] =>
      [...section.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/gu)].map(
        (match): unknown => JSON.parse(match[1] ?? ""),
      );
    const examples = sections
      .filter((section) => section !== comparison)
      .flatMap(readExamples);
    expect(examples.length).toBeGreaterThanOrEqual(2);
    const contract = TOOL_CONTRACTS.find(
      ({ name }) => name === "capture_browser_scenario",
    );
    if (contract === undefined)
      throw new Error("Missing browser scenario contract");
    for (const example of examples) contract.inputSchema.parse(example);

    const policies = readExamples(comparison);
    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies)
      compareBrowserScenariosInputSchema.shape.normalization.parse(policy);
  });

  it("matches every source-derived build-generated product fact", async () => {
    const catalog = await createProductCatalog(root);
    expect(catalog.setup_clients.map(({ id }) => id)).toEqual(
      SUPPORTED_CLIENT_DEFINITIONS.map(({ name }) => name),
    );
    expect(catalog.cli.commands).toHaveLength(CLI_COMMAND_NAMES.length);
    expect(catalog.providers.map(({ id }) => id)).toEqual(
      expect.arrayContaining(
        [
          OBJDUMP_PROVIDER_IDENTITY,
          RIZIN_PROVIDER_IDENTITY,
          GDB_PROVIDER_IDENTITY,
        ].map(({ id }) => id),
      ),
    );
    expect(
      catalog.providers.find(({ id }) => id === HOPPER_PROVIDER_IDENTITY.id)
        ?.capabilities,
    ).toEqual([...HOPPER_OPERATIONS].sort());
    expect(
      catalog.providers.find(({ id }) => id === GHIDRA_PROVIDER_IDENTITY.id)
        ?.capabilities,
    ).toEqual([...GHIDRA_OPERATIONS].sort());
    expect(
      catalog.providers.find(({ id }) => id === FRIDA_PROVIDER_IDENTITY.id)
        ?.capabilities,
    ).toEqual(
      TOOL_CONTRACTS.filter(({ name }) => name.includes("frida"))
        .map(({ name }) => name)
        .sort(),
    );
    expect(
      catalog.providers.find(({ id }) => id === BYTE_ENTROPY_PROVIDER.id),
    ).toEqual({
      id: "byte-entropy",
      name: "REA byte entropy",
      version: "1",
      capabilities: ["inspect_byte_entropy"],
    });
    expect(
      catalog.providers.find(({ id }) => id === PWNTOOLS_PROVIDER_IDENTITY.id)
        ?.capabilities,
    ).toEqual(["inspect_binary_layout", "inspect_recorded_crash"]);
    expect(
      JSON.parse(await readFile("docs/public/product-catalog.json", "utf8")),
    ).toEqual(catalog);
    expect(await serializeProductCatalog(catalog)).toBe(
      await readFile("docs/public/product-catalog.json", "utf8"),
    );
  });
});

describe("canonical CLI catalog", () => {
  it("uses the same primary command names as the REA registry", () => {
    const inventory = createCliInventory(cliCommands(createCli()));
    expect(inventory.primary).toEqual([...CLI_COMMAND_NAMES].sort());
    expect(inventory.aliases).toEqual([]);
  });

  it("describes every primary command argument and option", () => {
    expect(cliCommandDescriptionIssues(cliCommands(createCli()))).toEqual([]);
  });

  it("exposes the shared provider selector on every deep-analysis command", () => {
    const cli = createCli();
    for (const name of [
      "analyze",
      "inspect",
      "decompile",
      "xrefs",
      "trace",
      "trace-call-path",
      "function",
      "annotate-native-function",
      "inspect-native-api",
      "search",
    ]) {
      expect(cliCommandOptionNames(cliCommands(cli), name)).toContain(
        "provider",
      );
    }
  });

  it("does not impose a private result limit on feature tracing", () => {
    expect(
      cliCommandOptionNames(cliCommands(createCli()), "trace"),
    ).not.toContain("limit");
  });
});

describe("canonical product catalog drift", () => {
  it("rejects missing and repository-only links in an independently installed skill", async () => {
    const directory = await createTestTempDirectory("rea-skill-references-");
    const bundle = join(directory, "skill");
    await mkdir(bundle);
    await writeFile(join(directory, "repo-only.md"), "Repository-only guide");
    await writeFile(join(bundle, "local.md"), "Bundled guide");
    await writeFile(
      join(bundle, "SKILL.md"),
      [
        "[bundled](local.md#guide)",
        "[missing](missing.md)",
        "[repository-only](../repo-only.md)",
        "[public](https://example.test/guide)",
      ].join("\n"),
    );
    expect(await skillReferenceIssues(bundle)).toEqual([
      "SKILL.md: missing skill reference: missing.md",
      "SKILL.md: reference escapes installed skill bundle: ../repo-only.md",
    ]);
  });

  it("checks rendered skill references and images in document order", async () => {
    const bundle = await createTestTempDirectory("rea-skill-links-");
    await writeFile(join(bundle, "local guide.md"), "Guide");
    await writeFile(
      join(bundle, "SKILL.md"),
      [
        '[local](local%20guide.md?view=1#intro "Guide")',
        '[missing](missing.md "Guide")',
        "[outside][external]",
        '![image](picture.png "Diagram")',
        "[public](https://example.test/guide)",
        "[section](#intro)",
        "",
        "[external]: ../repo.md",
      ].join("\n"),
    );
    expect(await skillReferenceIssues(bundle)).toEqual([
      "SKILL.md: missing skill reference: missing.md",
      "SKILL.md: reference escapes installed skill bundle: ../repo.md",
      "SKILL.md: missing skill reference: picture.png",
    ]);
  });

  it("skips same-document and external skill references", async () => {
    const bundle = await createTestTempDirectory("rea-skill-external-");
    await writeFile(
      join(bundle, "SKILL.md"),
      [
        "[self]() [query](?view=1) [section](#intro)",
        "<tel:+123456> <ftp://example.org/file>",
        '[pic](//example.org/a.png "pic")',
        "[drive](C:/%00)",
      ].join("\n"),
    );
    expect(await skillReferenceIssues(bundle)).toEqual([
      "SKILL.md: invalid skill reference: C:/%00",
    ]);
  });

  it("ignores skill references in code examples", async () => {
    const bundle = await createTestTempDirectory("rea-skill-code-");
    await writeFile(
      join(bundle, "SKILL.md"),
      ["`[inline](missing.md)`", "~~~md", "[example](absent.md)", "~~~"].join(
        "\n",
      ),
    );
    expect(await skillReferenceIssues(bundle)).toEqual([]);
  });

  it("reports invalid skill references without dropping later issues", async () => {
    const bundle = await createTestTempDirectory("rea-skill-invalid-");
    await writeFile(
      join(bundle, "SKILL.md"),
      "[bad](%FF) [null](%00) [missing](later.md)",
    );
    expect(await skillReferenceIssues(bundle)).toEqual([
      "SKILL.md: invalid skill reference: %FF",
      "SKILL.md: invalid skill reference: %00",
      "SKILL.md: missing skill reference: later.md",
    ]);
  });

  it("requires setup-client facts in the installation guide and the skill's repair list", async () => {
    const catalog = await createProductCatalog(root);
    const drifted = {
      ...catalog,
      setup_clients: [
        ...catalog.setup_clients,
        {
          id: "future_client",
          display_name: "Future Client",
          format: "json",
          configuration: "managed",
        },
      ],
    };
    const issues = await documentationFactIssues(root, drifted);
    expect(issues).toContain(
      "docs/getting-started/installation.md: missing Future Client",
    );
    expect(issues).not.toContain("README.md: missing Future Client");
    expect(issues).toContain(
      ".agents/skills/reverse-engineer-anything/references/connection-and-recovery.md: missing `future_client`",
    );
  });

  const createCatalogFixture = async (contents: string) => {
    const path = await createTestTempFile(
      "rea-generated-catalog-",
      "catalog.json",
      contents,
    );
    return {
      path,
      ensure: (source: string, check: boolean) =>
        ensureGeneratedFile({
          path,
          source,
          check,
          generateCommand: "npm run docs:generate",
        }),
    };
  };

  it("fails check mode without rewriting a stale generated artifact", async () => {
    const { path, ensure } = await createCatalogFixture("stale\n");
    await expect(ensure("current\n", true)).rejects.toThrow("missing or stale");
    expect(await readFile(path, "utf8")).toBe("stale\n");
    await expect(ensure("current\n", false)).resolves.toEqual({
      changed: true,
    });
    expect(await readFile(path, "utf8")).toBe("current\n");
  });

  it("accepts and preserves native generated-file line endings", async () => {
    const { path, ensure } = await createCatalogFixture("current\r\n");
    await expect(ensure("current\n", true)).resolves.toEqual({
      changed: false,
    });
    expect(await readFile(path, "utf8")).toBe("current\r\n");
    await expect(ensure("updated\n", false)).resolves.toEqual({
      changed: true,
    });
    expect(await readFile(path, "utf8")).toBe("updated\r\n");
  });
});
