import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { parseConfig } from "../config/parseConfig.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { functionCoordinateContextsEqual } from "../domain/native/functionCoordinateContext.js";
import { providerLanguageRawTarget } from "../domain/rawBinary.fixture.js";
import { silentLogger } from "../logger.js";
import {
  ghidraProfileInstallationHost as host,
  simulatedLanguageModule,
} from "./GhidraInstallation.fixture.js";
import { resolveGhidraLanguageDefinition } from "./GhidraLanguageCatalog.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { GhidraProvider } from "./GhidraProvider.js";

// A community-style module: one .ldefs with several entries over shared files.
const COMMUNITY_LDEFS = `<?xml version="1.0" encoding="UTF-8"?>
<language_definitions>
  <language processor="F5SH" endian="little" size="32" variant="community"
            version="1.0" slafile="f5.sla" processorspec="f5.pspec"
            id="F5SH:LE:32:community">
    <description>Simulated community module</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5W" endian="big" size="16" variant="default"
            version="1.0" slafile="f5.sla" processorspec="f5.pspec"
            id="F5W:BE:16:default">
    <description>A 16-bit language</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5H" endian="little" size="32" variant="default"
            version="1.0" slafile="f5.sla" processorspec="f5.pspec"
            hidden="true" id="F5H:LE:32:default">
    <description>Hidden outside development mode</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5N" endian="little" size="32" variant="default"
            version="1.0" slafile="uncompiled.sla" processorspec="f5.pspec"
            id="F5N:LE:32:default">
    <description>Sources only</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5M" endian="little" size="32" variant="default"
            version="1.0" slafile="missing.sla" processorspec="f5.pspec"
            id="F5M:LE:32:default">
    <description>Neither compiled nor compilable</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5P" endian="little" size="32" variant="default"
            version="1.0" slafile="f5.sla" processorspec="absent.pspec"
            id="F5P:LE:32:default">
    <description>Incomplete module</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5U" endian="little" size="32" variant="default"
            version="1.0" slafile="../f5.sla" processorspec="f5.pspec"
            id="F5U:LE:32:default">
    <description>Outside its directory</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5Z" endian="little" size="128" variant="default"
            version="1.0" slafile="f5.sla" processorspec="f5.pspec"
            id="F5Z:LE:128:default">
    <description>Wider than any address REA admits</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
  <language processor="F5D" endian="little" size="32" variant="default"
            version="1.0" slafile="f5.sla" processorspec="f5.pspec"
            id="F5D:LE:32:default">
    <description>Defined twice</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
</language_definitions>
`;
const DUPLICATE_LDEFS = `<language_definitions>
  <language processor="F5D" endian="little" size="32" variant="default"
            version="1.0" slafile="f5.sla" processorspec="f5.pspec"
            id="F5D:LE:32:default">
    <description>Defined twice</description>
    <compiler name="default" spec="f5.cspec" id="default"/>
  </language>
</language_definitions>
`;
const FILES = {
  "f5.sla": "sla\u0004 compiled sleigh",
  "f5.pspec": "<processor_spec/>",
  "f5.cspec": "<compiler_spec/>",
} as const;
// Ghidra would compile this into uncompiled.sla on first load.
const UNCOMPILED_SLASPEC = "define endian=little;";

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
const MODULE = "Ghidra/Processors/F5/data/languages";
const DUPLICATE = "Ghidra/Extensions/F5D/data/languages";

const writeCommunityModule = async (root: string): Promise<void> => {
  const languages = await simulatedLanguageModule(root, "Ghidra/Processors/F5");
  await writeFile(join(languages, "f5.ldefs"), COMMUNITY_LDEFS);
  for (const [name, text] of Object.entries(FILES))
    await writeFile(join(languages, name), text);
  await writeFile(join(languages, "uncompiled.slaspec"), UNCOMPILED_SLASPEC);
};

let installDir = "";
beforeAll(async () => {
  installDir = await mkdtemp(join(tmpdir(), "rea-ghidra-provider-language-"));
  await writeCommunityModule(installDir);
  const duplicate = await simulatedLanguageModule(
    installDir,
    "Ghidra/Extensions/F5D",
  );
  await writeFile(join(duplicate, "dup.ldefs"), DUPLICATE_LDEFS);
});

// What an unknown ID's refusal says REA reads, and does not read.
const SCOPE =
  "REA reads the modules installed under the installation's Ghidra folder (such as Ghidra/Processors and Ghidra/Extensions) and GPL folder, not modules in Ghidra's user settings Extensions folder, where Ghidra's GUI installs extensions";
afterAll(async () => {
  if (installDir !== "") await rm(installDir, { recursive: true, force: true });
});

const resolve = (languageId: string, compilerSpecId = "default") =>
  resolveGhidraLanguageDefinition(
    installDir,
    { languageId, compilerSpecId },
    "12.1.4",
    new ArtifactResourceScope(),
  );

describe("Ghidra provider language catalog resolution", () => {
  it("digests the .ldefs document and the files its entry names", async () => {
    expect(await resolve("F5SH:LE:32:community")).toEqual({
      ok: true,
      value: {
        version: 1,
        root: "installation",
        address_bits: 32,
        files: {
          ldefs: {
            path: `${MODULE}/f5.ldefs`,
            sha256: sha256(COMMUNITY_LDEFS),
          },
          sla: { path: `${MODULE}/f5.sla`, sha256: sha256(FILES["f5.sla"]) },
          pspec: {
            path: `${MODULE}/f5.pspec`,
            sha256: sha256(FILES["f5.pspec"]),
          },
          cspec: {
            path: `${MODULE}/f5.cspec`,
            sha256: sha256(FILES["f5.cspec"]),
          },
        },
      },
    });
  });

  // A refusal names its own recovery where correcting the selection is not
  // the only fix; the rest keep the generic one.
  const unknown = (languageId: string) => ({
    reason: `${languageId} is not a language defined by Ghidra 12.1.4. ${SCOPE}`,
    recovery: {
      action: `Select a provider_language the installation defines, or copy the module folder that defines ${languageId}, with its Module.manifest, into ${join(installDir, "Ghidra", "Extensions")} and retry.`,
      diagnostics: {
        install_dir: installDir,
        extensions_dir: join(installDir, "Ghidra", "Extensions"),
        input: "provider_language",
      },
    },
  });
  const languages = () => join(installDir, MODULE);
  it.each([
    ["Absent:LE:32:default", "default", () => unknown("Absent:LE:32:default")],
    ["F5H:LE:32:default", "default", () => unknown("F5H:LE:32:default")],
    [
      "F5D:LE:32:default",
      "default",
      () => ({
        reason: `F5D:LE:32:default is defined by more than one .ldefs entry (${DUPLICATE}/dup.ldefs, ${MODULE}/f5.ldefs); REA cannot tell which one Ghidra loads`,
        recovery: {
          action:
            "Remove all but one of the modules that define F5D:LE:32:default from the installation, or select another language, and retry.",
          diagnostics: {
            install_dir: installDir,
            ldefs_paths: [`${DUPLICATE}/dup.ldefs`, `${MODULE}/f5.ldefs`],
            input: "provider_language",
          },
        },
      }),
    ],
    [
      "F5SH:LE:32:community",
      "gcc",
      () => ({
        reason:
          "compiler_spec_id must be one of F5SH:LE:32:community's compiler specs: default",
      }),
    ],
    [
      "F5N:LE:32:default",
      "default",
      () => ({
        reason:
          "F5N:LE:32:default has no compiled SLEIGH file uncompiled.sla. Ghidra would compile it into its installation when it loads the language, and REA does not change the installation",
        recovery: {
          action: `Compile the module's SLEIGH specification with ${join(installDir, "support", "sleigh")} ${join(languages(), "uncompiled.slaspec")}, which writes ${join(languages(), "uncompiled.sla")}, then retry.`,
          diagnostics: {
            sla_path: join(languages(), "uncompiled.sla"),
            slaspec_path: join(languages(), "uncompiled.slaspec"),
            compiler: join(installDir, "support", "sleigh"),
            input: "provider_language",
          },
        },
      }),
    ],
    [
      "F5M:LE:32:default",
      "default",
      () => ({
        reason:
          "F5M:LE:32:default has no compiled SLEIGH file missing.sla. Ghidra would compile it into its installation when it loads the language, and REA does not change the installation",
        recovery: {
          action:
            "Install a module that includes missing.sla or missing.slaspec, or select another language, and retry.",
          diagnostics: {
            sla_path: join(languages(), "missing.sla"),
            input: "provider_language",
          },
        },
      }),
    ],
    [
      "F5P:LE:32:default",
      "default",
      () => ({
        reason:
          "F5P:LE:32:default names pspec file absent.pspec, which is not beside its .ldefs file",
        recovery: {
          action:
            "Install the complete module that defines F5P:LE:32:default, or select another language, and retry.",
          diagnostics: {
            path: join(languages(), "absent.pspec"),
            role: "pspec",
            input: "provider_language",
          },
        },
      }),
    ],
    [
      "F5U:LE:32:default",
      "default",
      () => ({
        reason:
          'F5U:LE:32:default names its sla file "../f5.sla"; REA resolves definition files only beside the .ldefs file',
      }),
    ],
    [
      "F5Z:LE:128:default",
      "default",
      () => ({
        reason:
          "F5Z:LE:128:default declares no address size from 1 to 64 bits in its .ldefs entry",
      }),
    ],
  ])("refuses %s with %s", async (languageId, compilerSpecId, refusal) => {
    expect(await resolve(languageId, compilerSpecId)).toEqual({
      ok: false,
      error: { kind: "selection", ...refusal() },
    });
  });
});

const provider = (environment: Record<string, string> = {}) => {
  const parsed = parseConfig({
    GHIDRA_INSTALL_DIR: installDir,
    ...environment,
  });
  if (!parsed.ok) throw parsed.error;
  return new GhidraProvider(parsed.value, silentLogger, {}, host);
};
const target = (
  languageId: string,
  selection: { entryPoint: string; baseAddress?: string; fileBytes?: number },
) =>
  providerLanguageRawTarget(
    { provider: "ghidra", languageId, compilerSpecId: "default" },
    selection,
  );
const profile = async (subject: ReturnType<typeof target>) => {
  const resolved = await provider().resolveAnalysisProfile(subject);
  if (!resolved.ok) throw resolved.error;
  if (resolved.value.profile === null) throw new Error("expected a profile");
  return resolved.value.profile;
};

describe("Ghidra provider language catalog bounds", () => {
  const LDEFS_LIMIT = 4 * 1024 * 1024;
  const SLA_LIMIT = 16 * 1024 * 1024;
  const definitionAllowance = "The Ghidra language-definition read allowance";
  // An installed file over its fixed read allowance is a typed refusal that
  // reports the limit and its recovery, not a load selection to correct.
  it.each([
    {
      name: "an unexamined module manifest",
      file: "Ghidra/Extensions/Huge/Module.manifest",
      limit: LDEFS_LIMIT,
      boundary: "language_definition_bytes",
      allowance: definitionAllowance,
      // The module's ignored folders are unknown, so its .ldefs files are
      // unexamined too.
      languages: ["F5SH:LE:32:community", "Absent:LE:32:default"],
      diagnostics: { oversized_definition_count: 1 },
    },
    {
      name: "an unexamined .ldefs",
      file: "Ghidra/Extensions/Huge/data/languages/huge.ldefs",
      limit: LDEFS_LIMIT,
      boundary: "language_definition_bytes",
      allowance: definitionAllowance,
      // An unexamined file could define the same ID, so neither a single
      // definition nor absence is confirmed.
      languages: ["F5SH:LE:32:community", "Absent:LE:32:default"],
      diagnostics: { oversized_definition_count: 1 },
    },
    {
      name: "the selected language's .sla",
      file: `${MODULE}/f5.sla`,
      limit: SLA_LIMIT,
      boundary: "compiled_sleigh_bytes",
      allowance: "The Ghidra compiled SLEIGH read allowance",
      languages: ["F5SH:LE:32:community"],
      diagnostics: { role: "sla" },
    },
    {
      name: "the selected language's .pspec",
      file: `${MODULE}/f5.pspec`,
      limit: LDEFS_LIMIT,
      boundary: "language_definition_bytes",
      allowance: definitionAllowance,
      languages: ["F5SH:LE:32:community"],
      diagnostics: { role: "pspec" },
    },
  ])(
    "refuses $name over its fixed read allowance",
    async ({ file, limit, boundary, allowance, languages, diagnostics }) => {
      const root = await createTestTempDirectory("rea-ghidra-language-bound-");
      await writeCommunityModule(root);
      await simulatedLanguageModule(root, "Ghidra/Extensions/Huge");
      const path = join(root, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "");
      await truncate(path, limit + 1);
      for (const languageId of languages) {
        const resolved = await provider({
          GHIDRA_INSTALL_DIR: root,
        }).resolveAnalysisProfile(
          target(languageId, {
            baseAddress: "0x8c000000",
            entryPoint: "0x8c000010",
          }),
        );
        if (resolved.ok) throw new Error("expected a size refusal");
        expect(projectAnalysisError(resolved.error)).toMatchObject({
          code: "resource_constraint",
          retryable: false,
          details: {
            operation: "resolve_analysis_profile",
            resource: "file-size",
            reported_limits: { boundary, maximum: limit },
            refusal: {
              kind: "fixed_ceiling",
              allowance,
              allowance_kind: "input",
              limit,
              unit: "bytes",
              narrowing: expect.any(String),
            },
            diagnostics: { path, input: "provider_language", ...diagnostics },
          },
        });
      }
    },
  );
});

describe("Ghidra provider language profile", () => {
  it("commits the caller's language, its definition and no family", async () => {
    const committed = await profile(
      target("F5SH:LE:32:community", {
        baseAddress: "0x8c000000",
        entryPoint: "0x8c000010",
      }),
    );
    expect(committed.parameters).toMatchObject({
      target_format: "raw-binary",
      architecture: null,
      available_architectures: [],
      loader: "BinaryLoader",
      language_id: "F5SH:LE:32:community",
      compiler_spec_id: "default",
      language_selection: "caller-provider-language",
      language_definition: {
        version: 1,
        root: "installation",
        address_bits: 32,
        files: { sla: { sha256: sha256(FILES["f5.sla"]) } },
      },
      raw_load: {
        version: 2,
        base_address: "0x8c000000",
        provider_language: {
          provider: "ghidra",
          language_id: "F5SH:LE:32:community",
          compiler_spec_id: "default",
        },
        entries: [{ address: "0x8c000010", role: "entry", basis: "caller" }],
      },
      processor_labels: "not-applied",
    });
    expect(committed.parameters).not.toHaveProperty("entry_context");
    // raw_load holds the base and entry; flat copies would only repeat it.
    expect(committed.parameters).not.toHaveProperty("entry_point");
    expect(committed.parameters).not.toHaveProperty("base_address");
  });

  it.each([
    [{ entryPoint: "0xffff", fileBytes: 1 }, undefined],
    [
      { entryPoint: "0xfff0", fileBytes: 0x11 },
      "raw-binary mapping from 0xfff0 to 0x10000 must fit in the 16-bit address size that F5W:BE:16:default declares",
    ],
    [
      { baseAddress: "0x10000", entryPoint: "0x10000" },
      "raw-binary mapping from 0x10000 to 0x1001f must fit in the 16-bit address size that F5W:BE:16:default declares",
    ],
  ])(
    "checks the image against the declared address size: %j",
    async (selection, reason) => {
      const resolved = await provider().resolveAnalysisProfile(
        target("F5W:BE:16:default", selection),
      );
      if (reason === undefined) {
        expect(resolved.ok).toBe(true);
        return;
      }
      if (resolved.ok) throw new Error("expected a refusal");
      const projected = projectAnalysisError(resolved.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        details: { reason, constraint: "load_selection_rejected" },
      });
      expect(projected.details).not.toHaveProperty("field");
    },
  );

  it("refuses an unknown language as a load selection the caller can correct", async () => {
    const resolved = await provider().resolveAnalysisProfile(
      target("Absent:LE:32:default", { entryPoint: "0x0" }),
    );
    if (resolved.ok) throw new Error("expected a refusal");
    const extensionsDir = join(installDir, "Ghidra", "Extensions");
    expect(projectAnalysisError(resolved.error)).toMatchObject({
      code: "invalid_request",
      remediation: {
        action: `Select a provider_language the installation defines, or copy the module folder that defines Absent:LE:32:default, with its Module.manifest, into ${extensionsDir} and retry.`,
      },
      details: {
        reason: `Absent:LE:32:default is not a language defined by Ghidra 12.2. ${SCOPE}`,
        constraint: "load_selection_rejected",
        field: "provider_language",
        diagnostics: {
          install_dir: installDir,
          extensions_dir: extensionsDir,
          input: "provider_language",
        },
      },
    });
  });

  it("still refuses REA_GHIDRA_LANGUAGE_ID for a raw target", async () => {
    const resolved = await provider({
      REA_GHIDRA_LANGUAGE_ID: "F5SH:LE:32:community",
    }).resolveAnalysisProfile(
      target("F5SH:LE:32:community", { entryPoint: "0x0" }),
    );
    expect(resolved.ok).toBe(false);
  });

  it.each(["f5.ldefs", "f5.sla", "f5.pspec", "f5.cspec"])(
    "gives a module changed in place under the same ID a new identity: %s",
    async (name) => {
      const subject = target("F5SH:LE:32:community", { entryPoint: "0x0" });
      const before = await profile(subject);
      expect((await profile(subject)).digest).toBe(before.digest);
      const path = join(installDir, MODULE, name);
      const original =
        name === "f5.ldefs"
          ? COMMUNITY_LDEFS
          : FILES[name as keyof typeof FILES];
      await writeFile(
        path,
        name === "f5.ldefs"
          ? original.replace("Simulated", "Updated")
          : `${original}\n`,
      );
      try {
        const after = await profile(subject);
        expect(after.digest).not.toBe(before.digest);
        expect(functionCoordinateContextsEqual(before, after)).toBe(false);
      } finally {
        await writeFile(path, original);
      }
      expect((await profile(subject)).digest).toBe(before.digest);
    },
  );
});

describe("Ghidra provider language coordinates", () => {
  it("keys coordinates by the base, not the entry", async () => {
    const at = (entryPoint: string, baseAddress = "0x8c000000") =>
      profile(target("F5SH:LE:32:community", { baseAddress, entryPoint }));
    const first = await at("0x8c000010");
    const coordinates = (committed: typeof first) =>
      committed.parameters.function_coordinate_context;
    // Session identity covers the entry; coordinates do not.
    const other = await at("0x8c000014");
    expect(other.digest).not.toBe(first.digest);
    expect(coordinates(other)).toEqual(coordinates(first));
    expect(coordinates(await at("0x8d000010", "0x8d000000"))).not.toEqual(
      coordinates(first),
    );
  });
});
