import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import {
  access,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import {
  currentClientRegistrationCommand,
  classifyClientRegistrationCommand,
  registrationRuntimePath,
  transientClientLauncherPaths,
  transientLauncherRemediation,
} from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationInspections } from "../../../src/application/ClientRegistrationStatus.js";
import { javaScriptRuntime } from "../../../src/domain/runtimeVersion.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

/** A same-file alias outside a version manager, so nvm-hosted runners stay durable. */
const durableNodeOnPath = async (
  root: string,
  path: string,
): Promise<{ PATH: string; runtime: string }> => {
  const runtime = javaScriptRuntime(process.versions).id;
  const direct = registrationRuntimePath(
    process.execPath,
    runtime,
    { PATH: "" },
    "linux",
  );
  if (direct !== undefined) return { PATH: path, runtime: process.execPath };
  const bin = join(root, "durable-node");
  await mkdir(bin, { recursive: true });
  const alias = join(bin, runtime);
  await symlink(process.execPath, alias).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
  return { PATH: `${bin}:${path}`, runtime: alias };
};

it.skipIf(process.platform === "win32")(
  "registers a same-file PATH launcher whose manager-owned alias survives a version switch",
  async () => {
    const root = await createTestTempDirectory("rea-stable-launcher-alias-");
    const installs = join(root, "installs");
    const old = join(installs, "old");
    const next = join(installs, "next");
    const scriptWithin = (tag: string) =>
      join("node_modules", ".mise", `rea-agents@${tag}`, "scripts", "rea.mjs");
    for (const [version, tag] of [
      [old, "old"],
      [next, "next"],
    ] as const) {
      await mkdir(join(version, "bin"), { recursive: true });
      const script = join(version, scriptWithin(tag));
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "#!/usr/bin/env node\n", { mode: 0o700 });
      await symlink(script, join(version, "bin", "rea"));
    }
    const latest = join(installs, "latest");
    await symlink(old, latest, "dir");
    const unstable = join(latest, scriptWithin("old"));
    const alias = join(latest, "bin", "rea");
    const durable = await durableNodeOnPath(root, join(latest, "bin"));
    const command = currentClientRegistrationCommand({
      platform: "linux",
      entrypointPath: unstable,
      environment: { PATH: durable.PATH },
    });
    expect(command).toEqual([durable.runtime, alias, "mcp"]);
    expect(classifyClientRegistrationCommand(command, unstable)).toBe("owned");
    await rm(latest);
    await symlink(next, latest, "dir");
    await rm(old, { recursive: true });
    await expect(access(unstable)).rejects.toMatchObject({ code: "ENOENT" });
    await access(command[1]!);
    expect(await realpath(command[1]!)).toBe(join(next, scriptWithin("next")));
    expect(
      classifyClientRegistrationCommand(
        command,
        join(next, scriptWithin("next")),
      ),
    ).toBe("owned");
  },
);

it.skipIf(process.platform === "win32").each(["node", "bun"] as const)(
  "preserves a same-file %s runtime alias across a manager version switch",
  async (runtime) => {
    const root = await createTestTempDirectory("rea-stable-runtime-alias-");
    const old = join(root, "old");
    const next = join(root, "next");
    for (const [directory, contents] of [
      [old, "old runtime"],
      [next, "next runtime"],
    ] as const) {
      await mkdir(directory);
      await writeFile(join(directory, runtime), contents, { mode: 0o700 });
    }
    const latest = join(root, "latest");
    await symlink(old, latest, "dir");
    const executable = join(old, runtime);
    const alias = join(latest, runtime);
    const selected = registrationRuntimePath(
      executable,
      runtime,
      { PATH: latest },
      "linux",
    );
    expect(selected).toBe(alias);
    expect(await realpath(alias)).toBe(executable);

    await rm(latest);
    await symlink(next, latest, "dir");
    await rm(old, { recursive: true });
    await expect(access(executable)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await realpath(alias)).toBe(join(next, runtime));
    expect(
      registrationRuntimePath(
        join(next, runtime),
        runtime,
        { PATH: latest },
        "linux",
      ),
    ).toBe(selected);
  },
);

it.skipIf(process.platform === "win32")(
  "resolves an explicitly selected session script to the installed file",
  async () => {
    const root = await createTestTempDirectory("rea-session-entrypoint-");
    const directory = join(root, "custom-session");
    await mkdir(directory);
    const script = join(root, "rea.mjs");
    const entrypoint = join(directory, "rea");
    await writeFile(script, "// installed REA script\n");
    await symlink(script, entrypoint);
    const durable = await durableNodeOnPath(root, directory);
    const command = () =>
      currentClientRegistrationCommand({
        platform: "linux",
        entrypointPath: entrypoint,
        environment: { FNM_MULTISHELL_PATH: directory, PATH: durable.PATH },
      });
    expect(command()).toEqual([durable.runtime, script, "mcp"]);

    await rm(entrypoint);
    await writeFile(
      entrypoint,
      "// script installed only inside the session\n",
    );
    expect(command()).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "does not replace the selected runtime with a foreign executable or manager shim",
  async () => {
    const root = await createTestTempDirectory("rea-runtime-alias-identity-");
    const foreign = join(root, "foreign");
    const missing = join(root, "missing");
    const valid = join(root, "valid");
    const runtime = javaScriptRuntime(process.versions).id;
    const script = join(root, "rea.mjs");
    await writeFile(script, "// selected REA script\n");
    for (const directory of [foreign, missing, valid]) await mkdir(directory);
    await writeFile(join(foreign, runtime), '#!/bin/sh\nexec node "$@"\n', {
      mode: 0o700,
    });
    await symlink(join(root, "absent"), join(missing, runtime));
    await symlink(process.execPath, join(valid, runtime));
    expect(
      registrationRuntimePath(
        process.execPath,
        runtime,
        { PATH: `${foreign}:${missing}:relative` },
        "linux",
      ),
    ).toBe(
      registrationRuntimePath(process.execPath, runtime, { PATH: "" }, "linux"),
    );
    expect(
      registrationRuntimePath(
        process.execPath,
        runtime,
        { PATH: `${foreign}:${valid}` },
        "linux",
      ),
    ).toBe(join(valid, runtime));
    expect(
      currentClientRegistrationCommand({
        platform: "linux",
        entrypointPath: script,
        environment: { PATH: valid },
      }),
    ).toEqual([join(valid, runtime), script, "mcp"]);
    expect(
      registrationRuntimePath(
        process.execPath,
        runtime,
        { PATH: valid },
        "win32",
      ),
    ).toBe(
      registrationRuntimePath(process.execPath, runtime, { PATH: "" }, "win32"),
    );
    expect(
      registrationRuntimePath(
        "C:\\nodejs\\node.exe",
        "node",
        { PATH: valid },
        "win32",
      ),
    ).toBe("C:\\nodejs\\node.exe");
  },
);

it.skipIf(process.platform === "win32")(
  "checks the native PATH alias instead of collapsing a symlink parent segment",
  async () => {
    const root = await createTestTempDirectory("rea-runtime-path-parent-");
    const runtime = javaScriptRuntime(process.versions).id;
    await mkdir(join(root, "selected"));
    await mkdir(join(root, "other", "child"), { recursive: true });
    await mkdir(join(root, "other", "selected"));
    await symlink(join(root, "other", "child"), join(root, "link"));
    await symlink(process.execPath, join(root, "selected", runtime));
    await writeFile(
      join(root, "other", "selected", runtime),
      "foreign runtime\n",
      { mode: 0o700 },
    );
    expect(
      registrationRuntimePath(
        process.execPath,
        runtime,
        {
          PATH: `${root}/link/../selected`,
        },
        process.platform,
      ),
    ).toBe(
      registrationRuntimePath(process.execPath, runtime, { PATH: "" }, "linux"),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "retains unknown runtime identity after its executable disappears despite a known REA script",
  async () => {
    const home = await createTestTempDirectory("rea-removed-runtime-");
    const executable = join(home, "node");
    const script = join(home, "rea.mjs");
    const config = join(home, ".cursor", "mcp.json");
    await symlink(process.execPath, executable);
    await writeFile(script, "// selected REA script\n");
    await mkdir(join(home, ".cursor"));
    const command = [executable, script, "mcp"];
    const original = JSON.stringify({
      mcpServers: {
        rea: { command: executable, args: [script, "mcp"] },
      },
    });
    await writeFile(config, original);
    const inspect = () =>
      readClientRegistrationInspections(home, script, {
        platform: HOST_PLATFORM.platform,
        environment: {},
        selectedClientIds: ["cursor"],
      });
    expect(await inspect()).toContainEqual(
      expect.objectContaining({
        status: expect.objectContaining({
          client: "cursor",
          state: "aligned",
          command_identity: "owned",
        }),
      }),
    );
    await rm(executable);
    expect(classifyClientRegistrationCommand(command, script)).toBe("unknown");
    expect(await inspect()).toContainEqual(
      expect.objectContaining({
        status: expect.objectContaining({
          command_identity: "unknown",
          client: "cursor",
          state: "unknown",
          command,
          remediation: expect.any(String),
        }),
      }),
    );
    expect(await readFile(config, "utf8")).toBe(original);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps a same-file runtime alias outside a versioned Homebrew Cellar path",
  async () => {
    const root = await createTestTempDirectory("rea-cellar-runtime-");
    const selected = join(root, "Cellar", "node", "22.1.0", "bin", "node");
    const alias = join(root, "opt", "node", "bin", "node");
    await mkdir(dirname(selected), { recursive: true });
    await mkdir(dirname(alias), { recursive: true });
    await writeFile(selected, "runtime", { mode: 0o700 });
    await symlink(selected, alias);
    expect(
      registrationRuntimePath(selected, "node", { PATH: "" }, "linux"),
    ).toBeUndefined();
    expect(
      registrationRuntimePath(
        selected,
        "node",
        { PATH: dirname(alias) },
        "linux",
      ),
    ).toBe(alias);
  },
);

it("treats version-manager and package-cache launcher spellings as transient", () => {
  const command = (runtime: string) =>
    transientClientLauncherPaths([runtime, "rea.mjs", "mcp"], {}, "win32");
  expect(
    command(
      "C:\\Users\\a\\AppData\\Roaming\\nvm\\versions\\node\\v22\\node.exe",
    ),
  ).toEqual([
    "C:\\Users\\a\\AppData\\Roaming\\nvm\\versions\\node\\v22\\node.exe",
  ]);
  expect(
    command("C:\\Users\\a\\.volta\\tools\\image\\node\\22.1.0\\node.exe"),
  ).toEqual(["C:\\Users\\a\\.volta\\tools\\image\\node\\22.1.0\\node.exe"]);
  expect(
    command("C:\\Users\\a\\AppData\\Roaming\\nvm\\v22.1.0\\node.exe"),
  ).toEqual(["C:\\Users\\a\\AppData\\Roaming\\nvm\\v22.1.0\\node.exe"]);
  expect(
    registrationRuntimePath(
      "/home/alice/.nvm/versions/node/v22.1.0/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "C:\\Users\\a\\AppData\\Roaming\\nvm\\v22.1.0\\node.exe",
      "node",
      {},
      "win32",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath("C:\\node\\node.exe", "node", {}, "win32"),
  ).toBe("C:\\node\\node.exe");
  expect(
    registrationRuntimePath(
      "C:\\Users\\a\\AppData\\Local\\pnpm-cache\\dlx\\hash\\node.exe",
      "node",
      {},
      "win32",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "C:\\Users\\a\\AppData\\Local\\Volta\\tools\\image\\node\\22.1.0\\node.exe",
      "node",
      {},
      "win32",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.local/share/mise/installs/node/22.1.0/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.local/share/mise/installs/node/latest/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBe("/home/alice/.local/share/mise/installs/node/latest/bin/node");
  expect(
    registrationRuntimePath(
      "/opt/homebrew/Cellar/node/22.1.0/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.local/share/fnm/node-versions/v22.1.0/installation/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "C:\\Users\\a\\AppData\\Roaming\\fnm\\node-versions\\v22.1.0\\installation\\node.exe",
      "node",
      {},
      "win32",
    ),
  ).toBeUndefined();
  expect(
    transientClientLauncherPaths(
      ["/tmp/cache/_npx/abc/node", "/tmp/pnpm/dlx/hash/node", "mcp"],
      {},
      "linux",
    ),
  ).toEqual(["/tmp/cache/_npx/abc/node", "/tmp/pnpm/dlx/hash/node"]);
});

it.skipIf(process.platform === "win32")(
  "keeps selected entrypoint when PATH aliases are foreign, unresolved, unexecutable or relative",
  async () => {
    const root = await createTestTempDirectory("rea-unproven-launcher-alias-");
    const entrypoint = join(root, "selected.mjs");
    await writeFile(entrypoint, "selected", { mode: 0o700 });
    const foreign = join(root, "foreign");
    const missing = join(root, "missing");
    const unexecutable = join(root, "unexecutable");
    for (const path of [foreign, missing, unexecutable]) await mkdir(path);
    await writeFile(join(foreign, "rea"), "different program", { mode: 0o700 });
    await symlink(join(root, "absent"), join(missing, "rea"));
    // Same identity cannot be reached via an executable launcher when the selected
    // file itself has no executable bit; no shell wrapper is inferred or run.
    const selected = join(root, "unexecutable.mjs");
    await writeFile(selected, "selected", { mode: 0o600 });
    await symlink(selected, join(unexecutable, "rea"));
    const foreignPath = await durableNodeOnPath(
      root,
      `${foreign}:${missing}:relative`,
    );
    const unexecutablePath = await durableNodeOnPath(root, unexecutable);
    expect(
      currentClientRegistrationCommand({
        platform: "linux",
        entrypointPath: entrypoint,
        environment: { PATH: foreignPath.PATH },
      }),
    ).toEqual([foreignPath.runtime, entrypoint, "mcp"]);
    expect(
      currentClientRegistrationCommand({
        platform: "linux",
        entrypointPath: selected,
        environment: { PATH: unexecutablePath.PATH },
      }),
    ).toEqual([unexecutablePath.runtime, selected, "mcp"]);
    const windowsRuntime = registrationRuntimePath(
      process.execPath,
      javaScriptRuntime(process.versions).id,
      { PATH: "" },
      "win32",
    );
    expect(
      currentClientRegistrationCommand({
        platform: "win32",
        entrypointPath: entrypoint,
        environment: { PATH: foreign },
      }),
    ).toEqual(
      windowsRuntime === undefined ? [] : [windowsRuntime, entrypoint, "mcp"],
    );
  },
);

it("rejects versioned Aube store targets beneath mise latest and additional manager trees", () => {
  const storeEntrypoint =
    "/home/alice/.local/share/mise/installs/rea/latest/node_modules/.mise/rea-agents@6.7.0/node_modules/rea-agents/scripts/rea.mjs";
  expect(
    transientClientLauncherPaths(
      ["/usr/local/bin/node", storeEntrypoint, "mcp"],
      {},
      "linux",
    ),
  ).toEqual([storeEntrypoint]);
  expect(
    transientClientLauncherPaths(
      [
        "/usr/local/bin/node",
        "/home/alice/.local/share/mise/installs/rea/latest/node_modules/.bin/rea",
        "mcp",
      ],
      {},
      "linux",
    ),
  ).toEqual([]);
  expect(
    registrationRuntimePath(
      "/home/alice/.asdf/installs/nodejs/22.14.0/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.nodenv/versions/22.14.0/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.nvs/node/22.14.0/x64/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.nvs/default/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBe("/home/alice/.nvs/default/bin/node");
  expect(
    registrationRuntimePath(
      "/nix/store/abc123-nodejs-24.0.0/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/home/alice/.nix-profile/bin/node",
      "node",
      {},
      "linux",
    ),
  ).toBe("/home/alice/.nix-profile/bin/node");
  expect(
    registrationRuntimePath("/snap/node/9527/bin/node", "node", {}, "linux"),
  ).toBeUndefined();
  expect(
    registrationRuntimePath("/snap/node/current/bin/node", "node", {}, "linux"),
  ).toBe("/snap/node/current/bin/node");
  expect(registrationRuntimePath("/snap/bin/node", "node", {}, "linux")).toBe(
    "/snap/bin/node",
  );
});

it("recognizes Bunx execution caches without exported cache settings", () => {
  const cases = [
    ["linux", "/tmp/bunx-0-rea-agents@latest/node_modules/.bin/rea"],
    [
      "darwin",
      "/private/tmp/bunx-501-@scope/cli@1.0.0/node_modules/@scope/cli/bin.js",
    ],
    [
      "linux",
      "/custom/cache/.bunx-1000/rea-agents@latest+trust/node_modules/.bin/rea",
    ],
    [
      "linux",
      "/custom/cache/.bunx-1000/@scope/cli@tag@hash/node_modules/@scope/cli/bin.js",
    ],
    [
      "win32",
      "C:\\Temp\\bunx-0-rea-agents@latest\\node_modules\\.bin\\rea.cmd",
    ],
    [
      "win32",
      "C:\\Temp\\BUNX-0-@scope\\cli@1.0.0\\node_modules\\@scope\\cli\\bin.js",
    ],
  ] as const;
  for (const [platform, script] of cases) {
    const runtime =
      platform === "win32" ? "C:\\node\\node.exe" : "/usr/bin/node";
    expect(
      transientClientLauncherPaths([runtime, script, "mcp"], {}, platform),
      script,
    ).toEqual([script]);
  }
});

it("keeps durable paths that only resemble Bunx cache names", () => {
  for (const script of [
    "/opt/bunx-tools/bin/rea",
    "/work/bunx-0-project/node_modules/.bin/rea",
    "/work/.bunx-1000/project/node_modules/.bin/rea",
    "/opt/bunx-0-pkg@1.0.0/bin/rea",
    "/work/bunx-user-pkg@1.0.0/node_modules/.bin/rea",
    "/work/.bunx-user/pkg@1.0.0/node_modules/.bin/rea",
    "/work/bunx-0-pkg@/node_modules/.bin/rea",
    "/home/alice/.bun/bin/rea",
  ]) {
    expect(
      transientClientLauncherPaths(
        ["/usr/bin/node", script, "mcp"],
        {},
        "linux",
      ),
      script,
    ).toEqual([]);
  }
});

it.skipIf(process.platform === "win32")(
  "keeps a stable same-file alias outside a Bunx execution cache",
  async () => {
    const root = await createTestTempDirectory("rea-bunx-alias-");
    const selected = join(
      root,
      "bunx-0-pkg@latest",
      "node_modules",
      "pkg",
      "node",
    );
    const alias = join(root, "stable", "node");
    await mkdir(dirname(selected), { recursive: true });
    await mkdir(dirname(alias), { recursive: true });
    await writeFile(selected, "runtime", { mode: 0o700 });
    await symlink(selected, alias);
    expect(
      registrationRuntimePath(selected, "node", { PATH: "" }, "linux"),
    ).toBeUndefined();
    expect(
      registrationRuntimePath(
        selected,
        "node",
        { PATH: dirname(alias) },
        "linux",
      ),
    ).toBe(alias);
  },
);

it("recognizes configured version-manager environment roots", () => {
  expect(
    registrationRuntimePath(
      "/opt/js/tools/image/node/22.1.0/bin/node",
      "node",
      { VOLTA_HOME: "/opt/js" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/js/bin/node",
      "node",
      { VOLTA_HOME: "/opt/js" },
      "linux",
    ),
  ).toBe("/opt/js/bin/node");
  expect(
    registrationRuntimePath(
      "/custom/nvm/versions/node/v22.14.0/bin/node",
      "node",
      { NVM_DIR: "/custom/nvm" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "D:\\dev\\tools\\v22.14.0\\node.exe",
      "node",
      { nvm_home: "D:\\dev\\tools" },
      "win32",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/fnm/node-versions/v22.14.0/installation/bin/node",
      "node",
      { FNM_DIR: "/opt/fnm" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/fnm/aliases/default/bin/node",
      "node",
      { FNM_DIR: "/opt/fnm" },
      "linux",
    ),
  ).toBe("/opt/fnm/aliases/default/bin/node");
  expect(
    registrationRuntimePath(
      "/opt/mise-data/installs/node/22.14.0/bin/node",
      "node",
      { MISE_DATA_DIR: "/opt/mise-data" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/mise-data/shims/node",
      "node",
      { MISE_DATA_DIR: "/opt/mise-data" },
      "linux",
    ),
  ).toBe("/opt/mise-data/shims/node");
  expect(
    registrationRuntimePath(
      "/opt/mise-tools/node/22.14.0/bin/node",
      "node",
      { MISE_INSTALLS_DIR: "/opt/mise-tools" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/mise-tools/node/latest/bin/node",
      "node",
      { MISE_INSTALLS_DIR: "/opt/mise-tools" },
      "linux",
    ),
  ).toBe("/opt/mise-tools/node/latest/bin/node");
  expect(
    registrationRuntimePath(
      "/opt/asdf-root/installs/nodejs/22.14.0/bin/node",
      "node",
      { ASDF_DATA_DIR: "/opt/asdf-root" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/asdf-root/shims/node",
      "node",
      { ASDF_DATA_DIR: "/opt/asdf-root" },
      "linux",
    ),
  ).toBe("/opt/asdf-root/shims/node");
  expect(
    registrationRuntimePath(
      "/opt/nodenv-root/versions/22.14.0/bin/node",
      "node",
      { NODENV_ROOT: "/opt/nodenv-root" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/nodenv-root/shims/node",
      "node",
      { NODENV_ROOT: "/opt/nodenv-root" },
      "linux",
    ),
  ).toBe("/opt/nodenv-root/shims/node");
  expect(
    registrationRuntimePath(
      "/opt/nvs-root/node/22.14.0/x64/bin/node",
      "node",
      { NVS_HOME: "/opt/nvs-root" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/opt/nvs-root/default/bin/node",
      "node",
      { NVS_HOME: "/opt/nvs-root" },
      "linux",
    ),
  ).toBe("/opt/nvs-root/default/bin/node");
});

it("recognizes custom HOMEBREW_CELLAR roots and configured remediation paths", () => {
  expect(
    registrationRuntimePath(
      "/opt/pkg-cellar/node@22/22.14.0/bin/node",
      "node",
      { HOMEBREW_CELLAR: "/opt/pkg-cellar" },
      "darwin",
    ),
  ).toBeUndefined();
  expect(
    transientClientLauncherPaths(
      ["/opt/js/tools/image/node/22.1.0/bin/node", "/opt/bin/rea", "mcp"],
      { VOLTA_HOME: "/opt/js" },
      "linux",
    ),
  ).toEqual(["/opt/js/tools/image/node/22.1.0/bin/node"]);
  expect(
    transientLauncherRemediation(
      ["/opt/js/tools/image/node/22.1.0/bin/node"],
      "linux",
      "Run rea setup again.",
      { VOLTA_HOME: "/opt/js" },
    ),
  ).toContain("version-manager or package-cache path");
  expect(
    registrationRuntimePath(
      "C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\123_456\\node.exe",
      "node",
      {},
      "win32",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "C:\\custom\\multishell\\node.exe",
      "node",
      { FNM_MULTISHELL_PATH: "c:\\custom\\multishell" },
      "win32",
    ),
  ).toBeUndefined();
  expect(
    currentClientRegistrationCommand({
      platform: "win32",
      entrypointPath:
        "C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\123_456\\rea.cmd",
    }),
  ).toEqual([]);
  expect(
    transientClientLauncherPaths(
      [
        "C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\123_456\\node.exe",
        "C:\\bin\\rea.cmd",
        "mcp",
      ],
      {},
      "win32",
    ),
  ).toEqual([
    "C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\123_456\\node.exe",
  ]);
  expect(
    registrationRuntimePath(
      "/tmp/pnpm-dlx-proof/dlx/hash/node",
      "node",
      { npm_config_cache: "/tmp/pnpm-dlx-proof" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/tmp/bun-cache/package/node",
      "node",
      { BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache" },
      "linux",
    ),
  ).toBeUndefined();
  expect(
    registrationRuntimePath(
      "/usr/local/bin/node",
      "node",
      {
        npm_config_cache: "/tmp/pnpm-dlx-proof",
        BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache",
      },
      "linux",
    ),
  ).toBe("/usr/local/bin/node");
  expect(
    transientLauncherRemediation(
      ["C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\123_456\\node.exe"],
      "win32",
      "Run rea setup again.",
    ),
  ).toContain("uses a session path");
});

it.each([
  ["VOLTA_HOME", ["tools", "image", "node", "22.1.0", "bin", "node"]],
  ["BUN_INSTALL_CACHE_DIR", ["package", "rea.mjs"]],
] as const)(
  "recognizes canonical paths beneath a linked %s",
  async (setting, parts) => {
    const root = await createTestTempDirectory("rea-linked-launcher-root-");
    const physicalRoot = join(root, "physical-store");
    const linkedRoot = join(root, "configured-store");
    const stored = join(physicalRoot, ...parts);
    await mkdir(dirname(stored), { recursive: true });
    await writeFile(stored, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(
      physicalRoot,
      linkedRoot,
      process.platform === "win32" ? "junction" : "dir",
    );
    const selected = await realpath(stored);
    const environment = { [setting]: linkedRoot, PATH: "" };
    expect(
      registrationRuntimePath(selected, "node", environment, process.platform),
    ).toBeUndefined();
    expect(
      transientClientLauncherPaths(
        [join(root, "stable-node"), selected, "mcp"],
        environment,
        process.platform,
      ),
    ).toEqual([selected]);

    await rm(linkedRoot);
    expect(
      registrationRuntimePath(
        join(linkedRoot, ...parts),
        "node",
        environment,
        process.platform,
      ),
    ).toBeUndefined();
    const outside = join(root, "stable-node");
    await writeFile(outside, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(
      registrationRuntimePath(outside, "node", environment, process.platform),
    ).toBe(outside);
  },
);

it.skipIf(process.platform === "win32")(
  "preserves a stable same-file alias outside a linked manager root",
  async () => {
    const root = await createTestTempDirectory("rea-linked-manager-alias-");
    const physicalRoot = join(root, "physical-store");
    const linkedRoot = join(root, "configured-store");
    const stored = join(physicalRoot, "tools/image/node/22.1.0/bin/node");
    await mkdir(dirname(stored), { recursive: true });
    await writeFile(stored, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(physicalRoot, linkedRoot, "dir");
    const bin = join(root, "stable-bin");
    await mkdir(bin);
    const alias = join(bin, "node");
    await symlink(stored, alias);
    expect(
      registrationRuntimePath(
        await realpath(stored),
        "node",
        { VOLTA_HOME: linkedRoot, PATH: bin },
        process.platform,
      ),
    ).toBe(alias);
  },
);
