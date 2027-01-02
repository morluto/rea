import { clientSystemEnvironment } from "./verify/clients/system-environment.mjs";
import { initializeClientVerifierRepository } from "./verify/clients/workspace.mjs";
import { clientCatalogFixture } from "./verify/clients/catalog.mjs";
import { verifyClientSetup } from "./verify/clients/setup.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { importSelectedRuntime } from "./verify/clients/selected-runtime.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { saveVerifierCommandOutput } from "./lib/verifier-command-output.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import { readClientVersion } from "./verify/clients/version.mjs";
import { receiptContext, publishReceipt } from "./verify/clients/receipt.mjs";
import {
  createClientJavaScriptFixture,
  assertClientJavaScriptFixtureEvidence,
} from "./verify/clients/javascript-fixture.mjs";
import {
  findClientResult,
  isClientJavaScriptEvidence,
} from "./verify/clients/result-discovery.mjs";
import { createVerifierRun, completeVerifierRun } from "./lib/verifier-run.mjs";
import {
  hasGeminiFinalAnswer,
  hasGeminiSkillBody,
} from "./verify/clients/gemini-evidence.mjs";
import { createGeminiModelFixture } from "./verify/clients/gemini-model-fixture.mjs";
import { importVerifierSource } from "./lib/verifier-source-loader.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";

const { geminiUnsupportedLiteral } = await importVerifierSource(
  new URL("./lib/gemini-schema-literals.mts", import.meta.url).href,
  import.meta.url,
);

const repo = fileURLToPath(new URL("..", import.meta.url));
const runtimeRoot = process.env.REA_VERIFY_RUNTIME_ROOT ?? repo;
const [{ toolContract }, { contractsForToolFamilies }] = await Promise.all([
  importSelectedRuntime(runtimeRoot, "contracts/toolContracts.js", [
    "toolContract",
  ]),
  importSelectedRuntime(runtimeRoot, "contracts/toolFamilies.js", [
    "contractsForToolFamilies",
  ]),
]);
const command = process.env.REA_VERIFY_GEMINI_COMMAND ?? "gemini";
const mode = process.argv[2] ?? "call";
const entryPoint = /\.(c|m)?js$/iu.test(command) ? resolve(command) : undefined;
const launch = (args) =>
  entryPoint === undefined
    ? [command, args]
    : [process.execPath, [entryPoint, ...args]];
assert(
  ["chat", "scoped-chat", "call"].includes(mode),
  "Usage: verify-gemini-client.mjs [chat|scoped-chat|call]",
);
const catalogFixture = clientCatalogFixture(mode, contractsForToolFamilies);
const verifier = createVerifierRun();
const { path: lab } = await VerifierFixture.keepArtifacts({
  prefix: "rea-gemini-client-",
});
const account = join(lab, "account");
const profile = join(lab, "selected profile");
const workspace = join(lab, "workspace");
const configPath = join(profile, ".gemini", "settings.json");
const skillDirectory = join(
  profile,
  ".agents",
  "skills",
  "reverse-engineer-anything",
);
const skillPath = join(skillDirectory, "SKILL.md");
let clientVersion = null;
let fixture;
let passed = false;
let evidenceSeen = false;
let skillLoaded = false;
let expectedSkillBody;
let skillRequested = false;
let finalSeen = false;
let clientFinalSeen = false;
let catalogSize = null;
let schemasChecked = 0;
let examplesChecked = 0;
let artifactDigest;
const commands = await createVerifierCommands();
await withVerifierCleanup(async () => {
  await withVerifierCleanup(async () => {
    await Promise.all([
      mkdir(account),
      mkdir(workspace),
      mkdir(join(profile, ".gemini"), { recursive: true }),
    ]);
    await initializeClientVerifierRepository(commands, workspace);
    await writeFile(join(lab, "system-settings.json"), "{}\n");
    await writeFile(join(lab, "system-defaults.json"), "{}\n");
    const environment = {
      ...clientSystemEnvironment,
      PATH: process.env.PATH ?? "",
      USERPROFILE: account,
      GEMINI_CLI_HOME: profile,
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(lab, "system-settings.json"),
      GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(lab, "system-defaults.json"),
      GEMINI_CLI_NO_RELAUNCH: "1",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
      REA_PROCESS_RUN_ID: verifier.run_id,
    };
    try {
      const [binary, args] = launch(["--version"]);
      clientVersion = await readClientVersion(commands, binary, environment, {
        args,
      });
    } catch (cause) {
      const windowsHint =
        process.platform === "win32"
          ? " On Windows, select the JavaScript entry point; npm installs provide it as node_modules/@google/gemini-cli/bundle/gemini.js."
          : "";
      throw new Error(
        `Gemini preflight failed for ${command}; install Gemini CLI or set REA_VERIFY_GEMINI_COMMAND.${windowsHint} ${String(cause)}`,
        { cause },
      );
    }
    const original = JSON.stringify(
      {
        security: {
          auth: { selectedType: "gemini-api-key" },
          folderTrust: { enabled: false },
        },
        telemetry: { enabled: false },
        advanced: { autoConfigureMemory: false },
        model: { name: "gemini-2.5-flash", maxSessionTurns: 8 },
        mcpServers: { other: { command: "unrelated-server" } },
      },
      null,
      2,
    );
    await writeFile(configPath, original);
    await verifyClientSetup({
      client: "gemini_cli",
      commands,
      runtimeRoot,
      environment,
      workspace,
      lab,
      configPath,
      original,
      skillDirectory,
      setupArguments: catalogFixture.setupArguments,
      checkConfigured: (configured) =>
        assert.deepEqual(JSON.parse(configured).mcpServers.other, {
          command: "unrelated-server",
        }),
    });
    const installedSkill = await readFile(skillPath, "utf8");
    assert(installedSkill.includes("name: reverse-engineer-anything"));
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?/u.exec(
      installedSkill,
    );
    assert(frontmatter, "Installed skill must have authored frontmatter");
    expectedSkillBody = (frontmatter[2] ?? "").trim();
    assert(expectedSkillBody.length > 0);

    const target = await createClientJavaScriptFixture(lab);
    const schemaValidator = new Ajv2020({
      strict: false,
      validateFormats: false,
    });
    const decodeGeminiResult = (text) => {
      if (
        text.startsWith("<untrusted_context>\n") &&
        text.endsWith("\n</untrusted_context>")
      )
        return decodeGeminiResult(
          text.slice(
            "<untrusted_context>\n".length,
            -"\n</untrusted_context>".length,
          ),
        );
      return JSON.parse(text);
    };
    fixture = await createGeminiModelFixture({
      directory: lab,
      onRequest: async ({ body, tools }) => {
        const analysis = tools.find((t) =>
          t.name.endsWith("analyze_javascript_application"),
        );
        assert(analysis, "Gemini must expose the REA analysis tool");
        const prefix = analysis.name.slice(
          0,
          -"analyze_javascript_application".length,
        );
        const reaTools = catalogFixture.check(tools, prefix);
        catalogSize = reaTools.length;
        if (schemasChecked === 0) {
          for (const tool of reaTools) {
            assert(
              tool.parametersJsonSchema,
              `${tool.name}: missing advertised JSON Schema`,
            );
            assert(
              schemaValidator.validateSchema(tool.parametersJsonSchema),
              `${tool.name}: invalid advertised JSON Schema: ${JSON.stringify(schemaValidator.errors)}`,
            );
            const unsupportedLiteral = geminiUnsupportedLiteral(
              tool.parametersJsonSchema,
            )?.path;
            assert.equal(
              unsupportedLiteral,
              undefined,
              `${tool.name}: Gemini SDK declaration retains a boolean or empty-string const/enum at ${unsupportedLiteral}`,
            );
            const name = tool.name.slice(prefix.length);
            const contract = toolContract(name);
            const validate = schemaValidator.compile(tool.parametersJsonSchema);
            for (const example of contract.examples) {
              assert(
                validate(example.input),
                `${tool.name}: Gemini SDK declaration rejects canonical example ${example.title}: ${JSON.stringify(schemaValidator.errors)}`,
              );
              examplesChecked++;
            }
            schemasChecked++;
          }
        }
        const responses = body.contents
          .flatMap((c) => c.parts ?? [])
          .filter((p) => p.functionResponse)
          .map((p) => p.functionResponse);
        skillLoaded ||=
          expectedSkillBody !== undefined &&
          hasGeminiSkillBody(responses, skillDirectory, expectedSkillBody);
        const observed = findClientResult(
          responses,
          isClientJavaScriptEvidence,
          decodeGeminiResult,
        );
        if (observed) {
          const { evidence } = await assertClientJavaScriptFixtureEvidence(
            observed,
            target,
            toolContract,
          );
          const bytes = JSON.stringify(evidence);
          artifactDigest = createHash("sha256").update(bytes).digest("hex");
          await writeFile(join(lab, "gemini-evidence.json"), bytes);
          evidenceSeen = true;
        }
        if (mode !== "call" || evidenceSeen) {
          finalSeen = true;
          return [{ text: "REA_CLIENT_COMPATIBILITY_OK" }];
        }
        if (!skillRequested) {
          const skill = tools.find((t) => t.name === "activate_skill");
          assert(skill, "Gemini must expose its native skill activation tool");
          skillRequested = true;
          return [
            {
              functionCall: {
                name: skill.name,
                args: { name: "reverse-engineer-anything" },
              },
            },
          ];
        }
        assert(
          skillLoaded,
          "Gemini must load the installed personal REA skill",
        );
        return [
          {
            functionCall: {
              name: analysis.name,
              args: { input_path: target, format: "directory" },
            },
          },
        ];
      },
    });
    const response = await saveVerifierCommandOutput(
      () =>
        commands.exec(
          ...launch([
            "--model",
            "gemini-2.5-flash",
            "--approval-mode",
            mode !== "call" ? "default" : "yolo",
            "--allowed-mcp-server-names",
            "rea",
            "--output-format",
            "stream-json",
            "-p",
            mode !== "call"
              ? "Say hello briefly."
              : `Use REA to analyze the JavaScript directory ${target}. Report the result.`,
          ]),
          {
            env: {
              ...environment,
              GEMINI_API_KEY: "local-fixture-key",
              GOOGLE_GEMINI_BASE_URL: fixture.baseUrl,
            },
            cwd: workspace,
            timeout: 120_000,
            maxBuffer: 10 * 1024 * 1024,
            stdin: "pipe",
          },
        ),
      {
        stdout: join(lab, `${mode}.stdout`),
        stderr: join(lab, `${mode}.stderr`),
      },
    );
    clientFinalSeen = hasGeminiFinalAnswer(
      response.stdout,
      "REA_CLIENT_COMPATIBILITY_OK",
    );
    assert.equal(fixture.failure, undefined);
    assert(
      finalSeen && clientFinalSeen,
      "Gemini did not deliver the expected terminal answer.",
    );
    if (mode === "call") assert(evidenceSeen && skillLoaded);
  }, [
    () => commands.close(),
    async () => {
      await fixture?.close();
    },
  ]);
  passed = true;
}, [
  async () => {
    const lineage = await completeVerifierRun(verifier);
    await publishReceipt({
      client: "Gemini CLI",
      clientVersion,
      mode,
      schemasChecked,
      examplesChecked,
      passed,
      ...receiptContext(lab, runtimeRoot),
      modelFixture:
        "loopback native Gemini API adapter; token counts synthetic; no live Google API claim",
      skillDiscovery:
        "native GEMINI_CLI_HOME personal shared directory; isolated Git project",
      catalogSize,
      evidenceSeen,
      skillLoaded,
      artifactDigest,
      finalSeen,
      clientFinalSeen,
      requests: fixture?.requests,
      probes: fixture?.probes,
      fixtureFailure: fixture?.failure,
      verifier: lineage,
    });
  },
]);
