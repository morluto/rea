import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { loadDefaultCatalogIdentity } from "../dist/contracts/catalog/defaultCatalogIdentity.js";
import { PRODUCT_IDENTITY } from "../dist/identity.js";
import { resolveMcpStartupBudgets } from "../dist/config/mcpStartupBudgets.js";
import * as prompts from "./verify-package-prompts.mjs";
import { verifyPackageArtifactAndElectron } from "./verify-package-artifact.mjs";
import { verifyPackageDiscovery } from "./verify-package-discovery.mjs";
import { verifyPackageEnvironment } from "./verify-package-environment.mjs";
import { verifyPackageEvidence } from "./verify-package-evidence.mjs";
import { verifyPackageInstall } from "./verify-package-install.mjs";
import { verifyPackageUpdate } from "./verify-package-update.mjs";
import { verifyPackagePack } from "./verify-package-pack.mjs";
import { verifyPackagePlatform } from "./verify-package-platform.mjs";
import { verifyRepositorySkill } from "./verify-repository-skill.mjs";
import { verifyManaged } from "./verify-package-managed.mjs";
import { verifyUnknownProvider } from "./verify-package-unknown-provider.mjs";
import { withPackageVerifierCommands } from "./lib/verify-package-commands.mjs";
import { verifySkillToolCount } from "./lib/packaged-skill.mjs";
import { runSettledConcurrent } from "./lib/verify-package-core.mjs";
import { completeVerifierRun, createVerifierRun } from "./lib/verifier-run.mjs";
import {
  createVerifiedPackageMetadata,
  retainVerifiedPackage,
  writeVerifiedPackageManifest,
} from "./ci/verified-package.mjs";
import {
  measureMcpStartup,
  profileMcpModuleLoading,
} from "./lib/mcp-startup-probe.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import { removePackageSubdirectories } from "./lib/package-workspace-cleanup.mjs";

async function openPackageWorkspace(prefix) {
  const fixture = await VerifierFixture.open({ prefix, private: false });
  if (process.platform === "darwin" || process.platform === "linux")
    fixture.releaseAfter(() => removePackageSubdirectories(fixture.path));
  return { path: fixture.path, close: () => fixture.release() };
}

const root = process.cwd();
const retentionDirectory = process.env.REA_VERIFIED_PACKAGE_DIRECTORY;
const verifierRun = createVerifierRun();
const { path: workspace, close: closeWorkspace } =
  await openPackageWorkspace("rea-package-");
const evidenceRoot = join(workspace, "evidence");
const referenceRoot = join(workspace, "reference-source");
let mcpStartup;
let mcpModuleLoading;
let update;
let repositorySkill;
let report;
let retainedPackage;
let retentionMetadata;

const runStage = async (name, action) => {
  const started = performance.now();
  process.stderr.write(`[verify:package] ${name}: start\n`);
  const result = await action();
  process.stderr.write(
    `[verify:package] ${name}: complete (${Math.round(performance.now() - started)} ms)\n`,
  );
  return result;
};

const packageWorkspace = {
  path: workspace,
  close: () => runStage("workspace cleanup", closeWorkspace),
};
await withPackageVerifierCommands(packageWorkspace, async (commands) => {
  if (retentionDirectory !== undefined && retentionDirectory !== "") {
    const sourceSha = (
      await commands.exec("git", ["rev-parse", "HEAD"], { cwd: root })
    ).stdout.trim();
    retentionMetadata = createVerifiedPackageMetadata({
      sourceSha,
      runId: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      platform: process.platform,
      architecture: process.arch,
      packageVersion: PRODUCT_IDENTITY.packageVersion,
      nodeVersion: process.version,
    });
    await mkdir(retentionDirectory, { recursive: true });
    await unlink(join(retentionDirectory, "manifest.json")).catch((cause) => {
      if (!(
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "ENOENT"
      ))
        throw cause;
    });
  }
  const catalog = await loadDefaultCatalogIdentity();
  let archive;
  await runSettledConcurrent(
    [
      async () => {
        repositorySkill = await runStage("repository skill", async () => {
          const skill = await openPackageWorkspace("rea-package-skill-");
          return withPackageVerifierCommands(skill, (skillCommands) =>
            verifyRepositorySkill({
              commands: skillCommands,
              root,
              workspace: skill.path,
            }),
          );
        });
      },
      async () => {
        archive = await runStage("package archive", () =>
          verifyPackagePack({
            commands,
            root,
            workspace,
            catalog,
            extractPlugin: true,
          }),
        );
      },
    ],
    process.platform === "linux" ? 2 : 1,
    (prepare) => prepare(),
  );
  const { tarball, installSpec, extractedCli } = archive;
  const environmentData = await runStage("package environment", () =>
    verifyPackageEnvironment({
      root,
      workspace,
      evidenceRoot,
      referenceRoot,
    }),
  );
  const { cli, packageRunnerCli } = await runStage("package install", () =>
    verifyPackageInstall({
      commands,
      installSpec,
      prefix: environmentData.prefix,
      workspace,
      environment: environmentData.environment,
    }),
  );
  update = await runStage("package update", () =>
    verifyPackageUpdate({
      commands,
      prefix: environmentData.prefix,
      packageRoot: join(
        environmentData.prefix,
        "lib",
        "node_modules",
        PRODUCT_IDENTITY.packageName,
      ),
      tarball,
      workspace,
      environment: environmentData.environment,
    }),
  );
  const mcpTools = await verifySkillToolCount(catalog.counts.mcp_tools);
  mcpStartup = await runStage("MCP startup", () =>
    measureMcpStartup({
      commands,
      command: cli,
      args: ["mcp"],
      environment: {
        ...environmentData.environment,
      },
      policy: resolveMcpStartupBudgets(environmentData.environment),
    }),
  );
  mcpModuleLoading = await runStage("MCP module loading", () =>
    profileMcpModuleLoading({
      commands,
      command: cli,
      args: ["mcp"],
      environment: {
        ...environmentData.environment,
      },
      policy: resolveMcpStartupBudgets(environmentData.environment),
      packageName: PRODUCT_IDENTITY.packageName,
    }),
  );
  const cliEnvironment = { ...environmentData.environment };
  if (
    cliEnvironment.NODE_V8_COVERAGE === undefined &&
    cliEnvironment.NODE_DISABLE_COMPILE_CACHE !== "1"
  )
    cliEnvironment.NODE_COMPILE_CACHE ??= join(workspace, "cli-bytecode");
  const { supportedSetupHost, hopperSetupSupported } = await runStage(
    "package discovery",
    () =>
      verifyPackageDiscovery({
        commands,
        cli,
        environment: cliEnvironment,
      }),
  );
  const { verifyPackageCapabilities } =
    await import("./verify-package-capabilities.mjs");
  const installed = { commands, cli, workspace, environment: cliEnvironment };
  let artifactArchive;
  await runSettledConcurrent(
    [
      () => runStage("platform CLI", () => verifyPackagePlatform(installed)),
      async () => {
        const artifact = await runStage("artifact and Electron CLI", () =>
          verifyPackageArtifactAndElectron(installed),
        );
        artifactArchive = artifact.artifactArchive;
      },
      () => runStage("managed analysis CLI", () => verifyManaged(installed)),
      () =>
        runStage("unknown provider CLI", () =>
          verifyUnknownProvider(installed),
        ),
      () =>
        runStage("evidence CLI", () =>
          verifyPackageEvidence({ ...installed, evidenceRoot, referenceRoot }),
        ),
      () =>
        runStage("capabilities and providers CLI", () =>
          verifyPackageCapabilities(installed),
        ),
    ],
    2,
    (check) => check(),
  );
  const { verifyPackageSetup } = await import("./verify-package-setup.mjs");
  await runStage("setup and uninstall CLI", () =>
    verifyPackageSetup({
      commands,
      cli,
      packageRunnerCli,
      expectedToolCount: mcpTools,
      environment: cliEnvironment,
      home: environmentData.home,
      npxLog: environmentData.npxLog,
      claudeConfig: environmentData.claudeConfig,
      codexConfig: environmentData.codexConfig,
      cursorConfig: environmentData.cursorConfig,
      codexTarget: environmentData.codexTarget,
      cursorTarget: environmentData.cursorTarget,
      supportedSetupHost,
      hopperSetupSupported,
      root,
    }),
  );
  const { verifyPackageMcp } = await import("./verify-package-mcp.mjs");
  await runStage("extracted plugin MCP tools and evidence", () =>
    verifyPackageMcp({
      commands,
      cli: extractedCli,
      environment: environmentData.environment,
      evidenceRoot,
      artifactArchive,
    }),
  );
  report = {
    cli: true,
    analysisCli: true,
    artifactCli: true,
    managedCli: true,
    managedReconstructionCli: true,
    managedNativeVerificationCli: true,
    managedApplicationGraphCli: true,
    evidenceCli: true,
    incurMcpCommand: PRODUCT_IDENTITY.mcpCommand,
    lifecycleScriptsRequired: false,
    doctor: "platform-appropriate",
    setup: supportedSetupHost
      ? "planned-then-idempotent"
      : "unsupported-host-rejected",
    setupPlanReadOnly: supportedSetupHost,
    existingHopperPreserved: supportedSetupHost,
    clients: supportedSetupHost ? 4 : 0,
    backupReadback: supportedSetupHost,
    failureRecovery: supportedSetupHost,
    configSymlinkLifecycle: supportedSetupHost,
    skill: supportedSetupHost,
    skillReferences: supportedSetupHost,
    repositorySkill,
    mcpTools,
    mcpPrompts: prompts.names.length,
    promptCompletion: true,
    promptCompletionLifecycle: true,
    evidenceMcp: true,
    extractedPluginMcp: true,
    targetFree: true,
    targetLifecycle: true,
    update,
    mcpStartup,
    mcpModuleLoading,
  };
  if (retentionMetadata !== undefined) {
    retainedPackage = await retainVerifiedPackage({
      sourceTarball: tarball,
      directory: retentionDirectory,
      metadata: retentionMetadata,
    });
  }
});
const verifierLineage = await runStage("verifier lineage", () =>
  completeVerifierRun(verifierRun),
);
if (retainedPackage !== undefined)
  await writeVerifiedPackageManifest(
    retainedPackage.directory,
    retainedPackage.metadata,
  );
process.stdout.write(
  `${JSON.stringify({ verifier_run: verifierLineage, ...report })}\n`,
);
