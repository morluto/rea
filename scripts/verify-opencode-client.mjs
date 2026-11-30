import { clientCatalogFixture } from "./verify/clients/catalog.mjs";
import assert from "node:assert/strict";
import { verifyClientSetupAndReadSkillBody } from "./verify/clients/setup.mjs";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { currentClientRegistrationCommand } from "../dist/application/ClientRegistrationIdentity.js";
import { SELECTED_REGISTRATION_SETTINGS } from "../dist/application/SetupRegistrationEnvironment.js";
import { clientProjectConfigurationPaths } from "../dist/application/SupportedClientLocations.js";
import { AGENT_RESULT_BUDGET_ENVIRONMENT } from "../dist/domain/agentResultBudget.js";
import { registeredAubeShim } from "../dist/process/AubeBinShim.js";
import { isPathWithinRoot } from "../dist/domain/localPath.js";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { saveVerifierCommandOutput } from "./lib/verifier-command-output.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import { readClientVersion } from "./verify/clients/version.mjs";
import { receiptContext, publishReceipt } from "./verify/clients/receipt.mjs";
import {
  CLIENT_JAVASCRIPT_FIXTURE_SOURCE,
  assertClientJavaScriptFixtureEvidence,
} from "./verify/clients/javascript-fixture.mjs";
import {
  findClientResult,
  isClientJavaScriptEvidence,
} from "./verify/clients/result-discovery.mjs";
import { createVerifierRun, completeVerifierRun } from "./lib/verifier-run.mjs";
import {
  createOpenAiModelFixture,
  toolCallMessage,
} from "./verify/clients/model-fixture.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const runtimeRoot = process.env.REA_VERIFY_RUNTIME_ROOT ?? repo;
const command = process.env.REA_VERIFY_OPENCODE_COMMAND ?? "opencode";
const mode = process.argv[2] ?? "call";
const configFormat = process.env.REA_VERIFY_OPENCODE_CONFIG_FORMAT ?? "jsonc";
const dialect = process.env.REA_VERIFY_OPENCODE_DIALECT ?? "v2";
assert(
  ["chat", "scoped-chat", "call"].includes(mode),
  "Usage: verify-opencode-client.mjs [chat|scoped-chat|call]",
);
const configFilename = new Map([
  ["json", "opencode.json"],
  ["jsonc", "opencode.jsonc"],
]).get(configFormat);
assert(
  configFilename !== undefined,
  "REA_VERIFY_OPENCODE_CONFIG_FORMAT must be json or jsonc",
);
assert(
  ["v1", "v2"].includes(dialect),
  "REA_VERIFY_OPENCODE_DIALECT must be v1 or v2",
);

/** Catalog and Evidence fixtures load this checkout's contracts; refuse drift. */
async function assertMatchingVerifyRuntime(selectedRoot, checkoutRoot) {
  const [selectedPath, checkoutPath] = await Promise.all([
    realpath(selectedRoot),
    realpath(checkoutRoot),
  ]);
  if (selectedPath === checkoutPath) return;
  const [selectedPackage, checkoutPackage] = await Promise.all([
    readFile(join(selectedRoot, "package.json"), "utf8").then(JSON.parse),
    readFile(join(checkoutRoot, "package.json"), "utf8").then(JSON.parse),
  ]);
  assert.equal(
    selectedPackage.name,
    checkoutPackage.name,
    `REA_VERIFY_RUNTIME_ROOT must be a ${checkoutPackage.name} package`,
  );
  assert.equal(
    selectedPackage.version,
    checkoutPackage.version,
    `REA_VERIFY_RUNTIME_ROOT must match this checkout's package version (${checkoutPackage.version}); got ${selectedPackage.version}. Client catalog and Evidence fixtures load contracts from the checkout dist.`,
  );
  const [
    { contractsForToolFamilies: selectedContracts },
    { contractsForToolFamilies: checkoutContracts },
  ] = await Promise.all([
    import(
      pathToFileURL(join(selectedRoot, "dist/contracts/toolFamilies.js")).href
    ),
    import(
      pathToFileURL(join(checkoutRoot, "dist/contracts/toolFamilies.js")).href
    ),
  ]);
  assert.deepEqual(
    selectedContracts(undefined)
      .map(({ name }) => name)
      .sort(),
    checkoutContracts(undefined)
      .map(({ name }) => name)
      .sort(),
    "REA_VERIFY_RUNTIME_ROOT tool catalog must match this checkout; client fixtures assert the checkout contracts",
  );
}

await assertMatchingVerifyRuntime(runtimeRoot, repo);
const catalogFixture = clientCatalogFixture(mode);
/** Refuse foreign OpenCode V2 project layers above the lab workspace. */
async function assertNoAncestorOpenCodeProjectConfig(
  workspaceDirectory,
  selectedDialect,
) {
  if (selectedDialect !== "v2") return;
  const projectConfigs = clientProjectConfigurationPaths(
    { name: "opencode", format: "opencode" },
    workspaceDirectory,
    process.platform,
  );
  assert(
    projectConfigs.ok,
    "OpenCode V2 project configuration paths must resolve for the lab workspace",
  );
  for (const path of projectConfigs.value) {
    await access(path).then(
      () => {
        assert.fail(
          `OpenCode V2 would load ancestor project configuration at ${path}; remove it before claiming lab isolation`,
        );
      },
      (cause) => {
        if (cause?.code !== "ENOENT") throw cause;
      },
    );
  }
}
const verifier = createVerifierRun();
const { path: lab } = await VerifierFixture.keepArtifacts({
  prefix: "rea-opencode-client-",
});
const account = join(lab, "account");
const profile = join(lab, "selected profile");
const workspace = join(lab, "workspace");
const configPath = join(profile, configFilename);
const skillDirectory = join(
  account,
  ".agents",
  "skills",
  "reverse-engineer-anything",
);
assert.equal(
  isPathWithinRoot(skillDirectory, `${skillDirectory}-sibling/AGENTS.md`),
  false,
);
assert.equal(
  isPathWithinRoot(
    skillDirectory,
    join(skillDirectory, "..", "outside", "AGENTS.md"),
  ),
  false,
);
let clientVersion = null;
let fixture;
let passed = false;
let skillRequested = false;
let skillLoaded = false;
let expectedSkillBody;
let evidenceSeen = false;
let finalSeen = false;
let catalogSize = null;
let catalogSearchRequested = false;
let schemasChecked = 0;
let artifactDigest;
const commands = await createVerifierCommands();
await withVerifierCleanup(async () => {
  await withVerifierCleanup(async () => {
    await Promise.all([mkdir(account), mkdir(profile), mkdir(workspace)]);
    await commands.exec("git", ["init", "--quiet", workspace], {
      timeout: 30_000,
      stdin: "pipe",
    });
    const environment = {
      // A closed environment without PATH cannot start a client on either
      // platform, so the host environment is inherited and the client's own
      // directories are redirected into the lab. Clear caller OpenCode
      // configuration overrides so an inherited OPENCODE_CONFIG path or
      // OPENCODE_CONFIG_CONTENT payload cannot join the lab's selected layers.
      // Pin an unscoped, full REA catalog so inherited REA_MCP_TOOL_FAMILIES
      // or REA_MCP_TOOL_CATALOG_PROFILE=hot-cold cannot hide analysis tools
      // the fixture requires on the first model request. Clear every selected
      // registration setting from SetupRegistrationEnvironment and the
      // agent-result delivery budget so an inherited capacity, schema,
      // analysis, or budget seed cannot reject or summarize away the
      // fixture's tool calls. Delete those names case-insensitively: on
      // Windows a mixed-case alias such as Opencode_Config survives a
      // separate OPENCODE_CONFIG: undefined key, and WindowsOwnedProcess
      // filters only undefined entries.
      ...process.env,
      HOME: account,
      USERPROFILE: account,
      XDG_CONFIG_HOME: join(lab, "config"),
      XDG_CACHE_HOME: join(lab, "cache"),
      XDG_DATA_HOME: join(lab, "data"),
      XDG_STATE_HOME: join(lab, "state"),
      APPDATA: join(lab, "appdata", "roaming"),
      LOCALAPPDATA: join(lab, "appdata", "local"),
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      // OpenCode V1 isolates its native core from account plugins with this
      // variable. OpenCode V2 dropped it, so V2 isolates external plugin
      // packages through the `plugins` configuration and the redirected
      // configuration directory instead.
      ...(dialect === "v1" ? { OPENCODE_PURE: "true" } : {}),
      REA_PROCESS_RUN_ID: verifier.run_id,
    };
    const clearedEnvironmentNames = new Set([
      "opencode_config",
      "opencode_config_content",
      "opencode_config_dir",
      AGENT_RESULT_BUDGET_ENVIRONMENT.toLowerCase(),
      ...SELECTED_REGISTRATION_SETTINGS.map((name) => name.toLowerCase()),
    ]);
    for (const key of Object.keys(environment)) {
      if (clearedEnvironmentNames.has(key.toLowerCase()))
        delete environment[key];
    }
    environment.OPENCODE_CONFIG_DIR = profile;
    environment.REA_MCP_TOOL_CATALOG_PROFILE = "full";
    try {
      clientVersion = await readClientVersion(commands, command, environment);
    } catch (cause) {
      // npm installs put only an opencode.cmd shim on PATH; cross-spawn runs
      // that shim, and a desktop installation ships a real executable.
      const windowsPackage = dialect === "v1" ? "opencode-ai" : "@opencode/cli";
      const windowsHint =
        process.platform === "win32"
          ? ` On Windows, select the opencode executable, for example the npm package's node_modules/${windowsPackage}/bin/opencode.exe.`
          : "";
      throw new Error(
        `OpenCode preflight failed for ${command}; install OpenCode or set REA_VERIFY_OPENCODE_COMMAND.${windowsHint} ${String(cause)}`,
        { cause },
      );
    }
    const target = join(lab, "fixture α测试");
    await mkdir(target);
    await writeFile(join(target, "app.js"), CLIENT_JAVASCRIPT_FIXTURE_SOURCE);
    const schemaValidator = new Ajv2020({
      strict: false,
      validateFormats: false,
    });
    fixture = await createOpenAiModelFixture({
      directory: lab,
      prefix: "opencode",
      onRequest: async ({ body, tools, requestIndex }) => {
        // Native session-title requests do not execute the analyst's workflow.
        if (tools.length === 0)
          return { role: "assistant", content: "REA fixture title" };
        const analysis = tools.find((t) =>
          t.name.endsWith("analyze_javascript_application"),
        );
        if (
          !analysis &&
          mode === "scoped-chat" &&
          tools.some((tool) => tool.name === "execute")
        ) {
          if (!catalogSearchRequested) {
            catalogSearchRequested = true;
            return toolCallMessage("call_rea_catalog", "execute", {
              code: `const paths = []; let offset = 0;
                do {
                  const page = await search({ namespace: "rea", offset });
                  paths.push(...page.items.map(item => item.path));
                  if (!page.next) break;
                  if (page.next.offset <= offset) throw Error("OpenCode catalog cursor did not advance");
                  offset = page.next.offset;
                } while (true);
                return { reaCatalogPaths: paths };`,
            });
          }
          const result = findClientResult(
            body.messages.filter((message) => message.role === "tool"),
            (value) => Array.isArray(value.reaCatalogPaths),
          );
          assert(
            result,
            "OpenCode must return its native REA namespace search results",
          );
          catalogFixture.assertNames(result.reaCatalogPaths, "tools.rea.");
          catalogSize = result.reaCatalogPaths.length;
          finalSeen = true;
          return { role: "assistant", content: "REA_CLIENT_COMPATIBILITY_OK" };
        }
        assert(analysis, "OpenCode must expose the REA analysis tool");
        const prefix = analysis.name.slice(
          0,
          -"analyze_javascript_application".length,
        );
        const reaTools = catalogFixture.check(tools, prefix);
        catalogSize = reaTools.length;
        if (schemasChecked === 0) {
          for (const tool of reaTools) {
            assert(
              tool.parameters,
              `${tool.name}: missing advertised input schema`,
            );
            assert(
              schemaValidator.validateSchema(tool.parameters),
              `${tool.name}: invalid input schema: ${JSON.stringify(schemaValidator.errors)}`,
            );
            schemasChecked++;
          }
        }
        const replies = body.messages.filter((m) => m.role === "tool");
        skillLoaded ||= replies.some(
          (m) =>
            typeof m.content === "string" &&
            expectedSkillBody !== undefined &&
            m.content.includes(skillDirectory) &&
            m.content.includes(expectedSkillBody),
        );
        const observed = findClientResult(replies, isClientJavaScriptEvidence);
        if (observed) {
          const { evidence } = await assertClientJavaScriptFixtureEvidence(
            observed,
            target,
          );
          const bytes = JSON.stringify(evidence);
          artifactDigest = createHash("sha256").update(bytes).digest("hex");
          await writeFile(join(lab, "opencode-evidence.json"), bytes);
          evidenceSeen = true;
        }
        if (mode !== "call" || evidenceSeen) {
          finalSeen = true;
          return { role: "assistant", content: "REA_CLIENT_COMPATIBILITY_OK" };
        }
        assert(
          requestIndex <= 8,
          "Local model workflow exceeded its turn budget",
        );
        const call = (name, args) =>
          toolCallMessage(`call_rea_fixture_${requestIndex}`, name, args);
        if (!skillRequested) {
          const skill = tools.find((t) => t.name === "skill");
          assert(skill, "OpenCode must expose its native skill tool");
          skillRequested = true;
          // OpenCode V2 names the skill argument `id`; V1 accepted `name`.
          return call(skill.name, {
            [dialect === "v1" ? "name" : "id"]: "reverse-engineer-anything",
          });
        }
        assert(
          skillLoaded,
          "OpenCode must load the installed personal REA skill",
        );
        return call(analysis.name, { input_path: target, format: "directory" });
      },
    });
    // The registration REA's setup writes is the same launcher it selects for
    // itself. Seeding it keeps the lane on REA's own refresh path and proves
    // that a client-owned server option survives that refresh.
    const reaLauncher = currentClientRegistrationCommand({
      entrypointPath: join(runtimeRoot, "scripts/rea.mjs"),
      environment,
      platform: process.platform,
    });
    assert(
      (reaLauncher.length === 3 && reaLauncher[2] === "mcp") ||
        registeredAubeShim(reaLauncher) !== undefined,
      "REA must resolve a runtime/script/mcp launcher or an Aube-managed shim",
    );
    // OpenCode V2 groups MCP tools behind its Code Mode tool by default.
    // Call and chat observe the forwarded catalog as direct function tools
    // through the documented `codemode: false` option. Scoped-chat keeps the
    // default so it can exercise the paginated Code Mode search path.
    const reaServer = {
      type: "local",
      command: [...reaLauncher],
      ...(dialect === "v2" && mode !== "scoped-chat"
        ? { codemode: false }
        : {}),
    };
    const unrelatedServer = {
      type: "local",
      command: ["unrelated-server"],
      ...(dialect === "v2" ? { disabled: true } : { enabled: false }),
    };
    const original =
      (configFormat === "jsonc" ? "// Keep caller configuration.\n" : "") +
      JSON.stringify(
        {
          autoupdate: false,
          // OpenCode V2 reads additional skill sources as an array.
          skills:
            dialect === "v1"
              ? { paths: [join(account, ".agents", "skills")] }
              : [join(account, ".agents", "skills")],
          // OpenCode V2 replaced the V1 permission map with ordered rules.
          ...(dialect === "v1"
            ? { permission: { "*": "allow" } }
            : {
                permissions: [{ action: "*", resource: "*", effect: "allow" }],
              }),
          // No external plugin package may join the verified run.
          plugins: [],
          provider: {
            "rea-fixture": {
              npm: "@ai-sdk/openai-compatible",
              name: "REA local model fixture",
              options: {
                baseURL: fixture.baseUrl,
                apiKey: "local-fixture-key",
              },
              models: {
                "rea-client-fixture": {
                  name: "REA fixture",
                  tool_call: true,
                  limit: { context: 1_000_000, output: 4096 },
                },
              },
            },
          },
          // OpenCode V2 keeps server names under `mcp.servers`; the V1 table
          // placed them directly under `mcp`.
          mcp:
            dialect === "v2"
              ? { servers: { other: unrelatedServer, rea: reaServer } }
              : { other: unrelatedServer, rea: reaServer },
        },
        null,
        2,
      );
    await writeFile(configPath, original);
    expectedSkillBody = await verifyClientSetupAndReadSkillBody({
      setupArguments: catalogFixture.setupArguments,
      client: "opencode",
      commands,
      runtimeRoot,
      environment,
      workspace,
      lab,
      configPath,
      original,
      skillDirectory,
      checkConfigured: (configured) => {
        assert(configured.includes("unrelated-server"));
        if (configFormat === "jsonc")
          assert(configured.includes("// Keep caller configuration."));
      },
    });
    // OpenCode V2 loads every opencode.json(c) and .opencode/opencode.json(c)
    // from the filesystem root to cwd, including ancestors beyond the Git
    // root. A foreign file there can merge provider, plugin, or MCP settings
    // into the private server and launch unrelated code while the receipt
    // still claims external plugins were disabled.
    await assertNoAncestorOpenCodeProjectConfig(workspace, dialect);
    const response = await saveVerifierCommandOutput(
      () =>
        commands.exec(
          command,
          [
            "run",
            "--format",
            "json",
            // The shared background service keeps the environment it started
            // with, so it would ignore this lane's isolated configuration
            // directory. A private server reads the redirected one.
            ...(dialect === "v2" ? ["--standalone"] : []),
            "--model",
            "rea-fixture/rea-client-fixture",
            mode !== "call"
              ? "Say hello briefly."
              : `Use REA to analyze the JavaScript directory ${target}. Report the result.`,
          ],
          {
            env: environment,
            cwd: workspace,
            timeout: 120_000,
            maxBuffer: 10 * 1024 * 1024,
            stdin: "closed-pipe",
          },
        ),
      {
        stdout: join(lab, `${mode}.stdout`),
        stderr: join(lab, `${mode}.stderr`),
      },
    );
    assert.equal(fixture.failure, undefined);
    assert(
      finalSeen && response.stdout.includes("REA_CLIENT_COMPATIBILITY_OK"),
    );
    if (mode === "call") assert(evidenceSeen && skillLoaded);
    if (dialect === "v2" && mode === "scoped-chat")
      assert(
        catalogSearchRequested,
        "OpenCode scoped-chat must search the REA catalog through Code Mode",
      );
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
      client: "OpenCode",
      clientVersion,
      mode,
      configFormat,
      dialect,
      passed,
      ...receiptContext(lab, runtimeRoot),
      modelFixture:
        "loopback custom OpenAI-compatible provider; one-million-token fixture capacity and synthetic usage; no live provider claim",
      skillDiscovery:
        "caller-configured isolated shared directory; default OS home discovery unverified",
      externalPlugins:
        dialect === "v1"
          ? "disabled through native OPENCODE_PURE"
          : "disabled through the OpenCode V2 plugins configuration, a redirected configuration directory without a plugin directory, and confirmed absence of ancestor project configuration",
      mcpToolSurface:
        dialect === "v2"
          ? mode === "scoped-chat"
            ? "paginated Code Mode search through OpenCode V2's default execute tool"
            : "direct function tools through the OpenCode V2 codemode:false server option"
          : "direct function tools",
      catalogSize,
      schemasChecked,
      evidenceSeen,
      skillLoaded,
      artifactDigest,
      finalSeen,
      requests: fixture?.requests,
      probes: fixture?.probes,
      fixtureFailure: fixture?.failure,
      verifier: lineage,
    });
  },
]);
