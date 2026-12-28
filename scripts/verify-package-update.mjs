import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { open, readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { packageVerifierHomeEnvironment } from "./verify-package-home.mjs";
import {
  packageInstallEnvironment,
  runInstalledProbes,
  tarballEnvironment,
} from "./verify-package-install.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";

const transientRegistryReply = (error) => {
  if (!(
    error instanceof TypeError &&
    error.cause instanceof Error &&
    "code" in error.cause
  ))
    return;
  switch (error.cause.code) {
    case "ECONNRESET":
      return { status: 502, body: "npm registry connection reset" };
    case "UND_ERR_CONNECT_TIMEOUT":
      return { status: 504, body: "npm registry connection timed out" };
  }
};

async function serveDependency(requested, response) {
  const upstreamUrl = new URL("https://registry.npmjs.org");
  upstreamUrl.pathname = requested.pathname;
  upstreamUrl.search = requested.search;
  const upstream = await fetch(upstreamUrl);
  const body = Buffer.from(await upstream.arrayBuffer());
  if (upstream.status === 200) {
    for (const name of ["cache-control", "date", "age", "expires", "vary"]) {
      const value = upstream.headers.get(name);
      if (value !== null) response.setHeader(name, value);
    }
  }
  response.writeHead(upstream.status, {
    "Content-Type":
      upstream.headers.get("content-type") ?? "application/octet-stream",
  });
  response.end(body);
}

async function archiveIntegrity(tarball) {
  const file = await open(tarball, "r");
  return withVerifierCleanup(async () => {
    const hash = createHash("sha512");
    const chunk = Buffer.alloc(1024 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return `sha512-${hash.digest("base64")}`;
  }, [() => file.close()]);
}

function verifyUpdatedCli(runInstalledCli, version) {
  return runInstalledProbes(
    async () => {
      const current = (await runInstalledCli("--version")).trim();
      if (current !== version)
        throw new Error(`Updated executable reported ${current}`);
    },
    async () => {
      const help = await runInstalledCli("--help");
      if (!/^\s{2}update\s/mu.test(help) || /^\s{2}upgrade\s/mu.test(help))
        throw new Error(
          "Updated CLI did not expose update as its sole maintenance command",
        );
    },
  );
}

export async function verifyPackageUpdate({
  prefix,
  packageRoot,
  tarball,
  workspace,
  environment,
  commands,
}) {
  const metadataPath = join(packageRoot, "package.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  const integrity = await archiveIntegrity(tarball);
  let archive;
  const entry = join(packageRoot, "scripts", "rea.mjs");
  const home = join(workspace, "update-home");
  const homeEnvironment = packageVerifierHomeEnvironment(home, environment);
  const codexPath = join(homeEnvironment.CODEX_HOME, "config.toml");
  const originalConfig =
    '[mcp_servers.rea]\ncommand = "npx"\nargs = ["-y", "rea-agents@0.0.0", "mcp"]\n';
  await mkdir(dirname(codexPath), { recursive: true });
  await writeFile(codexPath, originalConfig);
  let fixtureFailure;
  const fixture = new AbortController();
  const server = createServer((request, response) => {
    void serveRegistry(request, response).catch((error) => {
      const retry = transientRegistryReply(error);
      if (retry === undefined) {
        fixtureFailure ??= { cause: error };
        fixture.abort(fixtureFailure.cause);
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(retry?.status ?? 500, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(retry?.body ?? String(error));
    });
  });
  let registry;
  async function serveRegistry(request, response) {
    const requested = new URL(
      request.url.startsWith("/") ? `${registry}${request.url}` : request.url,
    );
    const { pathname } = requested;
    if (pathname === "/rea-agents") {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          name: metadata.name,
          "dist-tags": { latest: metadata.version },
          versions: {
            [metadata.version]: {
              ...metadata,
              dist: {
                tarball: `${registry}/release.tgz`,
                integrity,
              },
            },
          },
        }),
      );
    } else if (pathname === "/release.tgz") {
      archive ??= readFile(tarball).then((bytes) => {
        if (
          `sha512-${createHash("sha512").update(bytes).digest("base64")}` !==
          integrity
        )
          throw new Error("Package archive changed during update verification");
        return bytes;
      });
      response.end(await archive);
    } else if (request.method === "POST") {
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
    } else {
      await serveDependency(requested, response);
    }
  }
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  return withVerifierCleanup(async () => {
    try {
      const address = server.address();
      if (typeof address !== "object" || address === null)
        throw new Error("Registry fixture did not bind");
      registry = `http://127.0.0.1:${address.port}`;
      const generatedPath = join(
        packageRoot,
        "dist",
        "generatedPackageMetadata.js",
      );
      const generated = await readFile(generatedPath, "utf8");
      const previousVersion = "0.0.0";
      const previousGenerated = generated.replace(
        `version: "${metadata.version}"`,
        `version: "${previousVersion}"`,
      );
      if (previousGenerated === generated)
        throw new Error("Could not create previous-release identity fixture");
      await writeFile(generatedPath, previousGenerated);
      await writeFile(
        metadataPath,
        JSON.stringify({ ...metadata, version: previousVersion }),
      );
      const runtimeEnvironment = {
        ...homeEnvironment,
        OPENCODE_CONFIG: join(home, ".config", "opencode", "opencode.json"),
        npm_config_prefix: prefix,
        npm_config_registry: registry,
      };
      const runInstalledCli = async (option) =>
        (
          await commands.exec(process.execPath, [entry, option], {
            env: runtimeEnvironment,
          })
        ).stdout;
      const previous = (await runInstalledCli("--version")).trim();
      if (previous !== previousVersion)
        throw new Error(`Previous-release fixture reported ${previous}`);
      const harness = join(workspace, "verify-update.mjs");
      await writeFile(
        harness,
        `
import { runUpdate } from ${JSON.stringify(pathToFileURL(join(packageRoot, "dist/application/Update.js")).href)};
import { systemUpdateHost } from ${JSON.stringify(pathToFileURL(join(packageRoot, "dist/application/UpdateRuntime.js")).href)};
const host = systemUpdateHost(${JSON.stringify(packageRoot)}, ${JSON.stringify(home)});
const result = await runUpdate(${JSON.stringify(previousVersion)}, host, "structured");
process.stdout.write(JSON.stringify(result));
if (result.status === "failed") process.exitCode = 1;
`,
      );
      const result = JSON.parse(
        (
          await commands.exec(process.execPath, [harness], {
            env: {
              ...packageInstallEnvironment(
                tarballEnvironment(runtimeEnvironment),
              ),
              npm_config_update_notifier: "false",
            },
            cwd: workspace,
            signal: fixture.signal,
            diagnosticBytes: 16 * 1024 * 1024,
          })
        ).stdout,
      );
      if (
        result.status !== "updated" ||
        result.installedVersion !== metadata.version ||
        result.command.at(-1) !== `${metadata.name}@${metadata.version}` ||
        result.maintenance.status !== "planned" ||
        result.maintenance.scope.clients.join(",") !== "codex" ||
        result.maintenance.scope.skill !== false
      )
        throw new Error(
          `Packaged updater failed its exact-release contract: ${JSON.stringify(result)}`,
        );
      if ((await readFile(codexPath, "utf8")) !== originalConfig)
        throw new Error(
          "Update applied integration maintenance without approval",
        );
      await verifyUpdatedCli(runInstalledCli, metadata.version);
      if (fixtureFailure !== undefined) throw fixtureFailure.cause;
      return {
        installed_version: result.installedVersion,
        exact_release: true,
        maintenance_read_only: true,
      };
    } catch (error) {
      throw fixtureFailure === undefined ? error : fixtureFailure.cause;
    }
  }, [
    async () => {
      server.closeAllConnections();
      await new Promise((resolveClose, reject) =>
        server.close((error) =>
          error === undefined ? resolveClose() : reject(error),
        ),
      );
    },
  ]);
}
