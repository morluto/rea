import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { parseClientConfiguration } from "../../../src/application/ClientConfigurationDocument.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

const put = async (
  path: string,
  document: Record<string, unknown> | string,
) => {
  await mkdir(dirname(path), { recursive: true });
  const text =
    typeof document === "string" ? document : JSON.stringify(document);
  await writeFile(path, text);
  return text;
};

const piRegistration = {
  command: "npx",
  args: ["-y", "rea-agents", "mcp"],
  enabled: false,
};
const openCodeRegistration = {
  type: "local",
  command: ["npx", "-y", "rea-agents", "mcp"],
};
const openCodePeer = { type: "local", command: ["unrelated", "mcp"] };
const openCodeRemote = { type: "remote", url: "https://example.invalid/mcp" };

for (const distinctAlias of [false, true]) {
  cliTest.skipIf(distinctAlias && process.platform === "win32")(
    distinctAlias
      ? "project uninstall still refuses distinct paths to the same configuration file"
      : "project uninstall edits a configuration in a selected .opencode directory once",
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-project-path-occurrences-",
      );
      const project = join(root, ".opencode");
      const path = join(project, "opencode.json");
      const alias = join(project, "opencode.jsonc");
      const original = await put(path, {
        mcp: { servers: { rea: openCodeRegistration, peer: openCodePeer } },
      });
      if (distinctAlias) await symlink(path, alias);
      const result = await cli.run({
        arguments: ["uninstall", "--project", project, "--json"],
        environment: await registrationEnvironment(join(root, "home")),
        cwd: root,
      });
      if (distinctAlias) {
        expect(result.exitCode, result.stdout).toBe(1);
        expect(result.json).toMatchObject({
          status: "failed",
          items: expect.arrayContaining([
            expect.objectContaining({
              name: "opencode",
              detail: expect.stringContaining(
                "Multiple selected configuration paths alias",
              ),
            }),
          ]),
        });
        expect(await readFile(path, "utf8")).toBe(original);
        await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.json).toMatchObject({
        status: "complete",
        items: expect.arrayContaining([
          expect.objectContaining({
            name: "opencode",
            status: "removed",
            configuration_path: path,
          }),
        ]),
      });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        mcp: { servers: { peer: openCodePeer } },
      });
      expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    },
  );
}

cliTest(
  "uninstall selects an explicit project, including disabled owned rows, while leaving ancestor and user files intact",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-project-uninstall-");
    const home = join(root, "home");
    const parent = join(root, "workspace");
    const project = join(parent, "selected");
    const piPath = join(project, ".pi", "mcp.json");
    const openCodePath = join(project, "opencode.jsonc");
    const environment = await registrationEnvironment(home);
    const piUser = join(home, ".pi", "agent", "mcp.json");
    const userOriginal = await put(piUser, {
      mcpServers: { peer: { command: "unrelated" } },
    });
    await put(join(home, ".pi", "agent", "trust.json"), { [project]: true });
    const ancestor = join(parent, "opencode.json");
    const ancestorOriginal = await put(ancestor, {
      mcp: { servers: { ancestor: openCodePeer } },
    });
    const piOriginal = await put(piPath, {
      mcpServers: { rea: piRegistration, peer: { command: "unrelated" } },
    });
    const openCodeOriginal = await put(openCodePath, {
      mcp: { servers: { rea: openCodeRegistration, peer: openCodePeer } },
    });
    const mastraFiles = await Promise.all(
      [
        join(project, ".mcp.json"),
        join(project, ".mastracode", "mcp.json"),
      ].map(async (path) => ({
        path,
        text: await put(path, {
          mcpServers: {
            rea: { command: "npx", args: ["-y", "rea-agents", "mcp"] },
          },
        }),
      })),
    );
    const run = (cwd: string, ...arguments_: string[]) =>
      cli.run({
        arguments: ["uninstall", ...arguments_, "--json"],
        environment,
        cwd,
      });

    const ordinary = await run(project);
    expect(ordinary.exitCode, ordinary.stdout).toBe(0);
    expect(await readFile(piPath, "utf8")).toBe(piOriginal);
    expect(await readFile(openCodePath, "utf8")).toBe(openCodeOriginal);

    const incompatible = await run(root, "--project", project, "--purge-data");
    expect(incompatible.exitCode, incompatible.stdout).toBe(1);
    expect(await readFile(piPath, "utf8")).toBe(piOriginal);

    const selected = await run(root, "--project", project);
    expect(selected.exitCode, selected.stdout).toBe(0);
    expect(selected.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "pi",
          status: "removed",
          configuration_path: piPath,
        }),
        expect.objectContaining({
          name: "opencode",
          status: "removed",
          configuration_path: openCodePath,
        }),
      ]),
    });
    expect(JSON.parse(await readFile(piPath, "utf8"))).toEqual({
      mcpServers: { peer: { command: "unrelated" } },
    });
    expect(JSON.parse(await readFile(openCodePath, "utf8"))).toEqual({
      mcp: { servers: { peer: openCodePeer } },
    });
    expect(await readFile(`${piPath}.rea.backup`, "utf8")).toBe(piOriginal);
    expect(await readFile(`${openCodePath}.rea.backup`, "utf8")).toBe(
      openCodeOriginal,
    );
    expect(await readFile(ancestor, "utf8")).toBe(ancestorOriginal);
    expect(await readFile(piUser, "utf8")).toBe(userOriginal);
    for (const { path, text } of mastraFiles) {
      expect(await readFile(path, "utf8")).toBe(text);
      await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  },
);

for (const { kind, retained } of [
  {
    kind: "foreign local",
    retained: { type: "local", command: ["npx", "-y", "other-package", "mcp"] },
  },
  { kind: "remote", retained: openCodeRemote },
]) {
  cliTest(
    `uninstall removes shadowed OpenCode and Pi registrations while retaining the effective ${kind} row`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-project-shadowed-uninstall-",
      );
      const home = join(root, "home");
      const project = join(root, "selected");
      const lower = join(project, "opencode.json");
      const higher = join(project, "opencode.jsonc");
      const pi = join(project, ".pi", "mcp.json");
      const environment = await registrationEnvironment(home);
      await put(join(home, ".pi", "agent", "trust.json"), { [project]: true });
      const lowerOriginal = await put(lower, {
        mcp: { servers: { rea: openCodeRegistration, peer: openCodePeer } },
      });
      const higherOriginal = await put(higher, {
        mcp: { servers: { rea: retained } },
      });
      const piOriginal = await put(pi, {
        mcpServers: { rea: piRegistration, peer: { command: "unrelated" } },
      });

      const result = await cli.run({
        arguments: ["uninstall", "--project", project, "--json"],
        environment,
        cwd: root,
      });
      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.json).toMatchObject({ status: "complete" });
      expect(JSON.parse(await readFile(lower, "utf8"))).toEqual({
        mcp: { servers: { peer: openCodePeer } },
      });
      expect(JSON.parse(await readFile(pi, "utf8"))).toEqual({
        mcpServers: { peer: { command: "unrelated" } },
      });
      expect(await readFile(`${lower}.rea.backup`, "utf8")).toBe(lowerOriginal);
      expect(await readFile(`${pi}.rea.backup`, "utf8")).toBe(piOriginal);
      expect(await readFile(higher, "utf8")).toBe(higherOriginal);
      await expect(readFile(`${higher}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
}

cliTest(
  "uninstall skips a project candidate beneath a regular file before reading unrelated user data",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-project-absent-uninstall-");
    const home = join(root, "home");
    const project = join(root, "selected");
    const piUser = join(home, ".pi", "agent", "mcp.json");
    const blocker = join(project, ".pi");
    const openCode = join(project, "opencode.json");
    const environment = await registrationEnvironment(home);
    const userOriginal = await put(piUser, "{ malformed");
    const blockerOriginal = await put(blocker, "ordinary file");
    const original = await put(openCode, {
      mcp: { servers: { rea: openCodeRegistration, peer: openCodePeer } },
    });

    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment,
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({ name: "opencode", status: "removed" }),
      ]),
    });
    expect(result.json).not.toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: "pi" })]),
    });
    expect(JSON.parse(await readFile(openCode, "utf8"))).toEqual({
      mcp: { servers: { peer: openCodePeer } },
    });
    expect(await readFile(`${openCode}.rea.backup`, "utf8")).toBe(original);
    expect(await readFile(piUser, "utf8")).toBe(userOriginal);
    expect(await readFile(blocker, "utf8")).toBe(blockerOriginal);
  },
);

for (const [scenario, trusted, fallback, status = "failed"] of [
  ["Pi trust is denied", false, undefined],
  ["a user fallback would become active", true, { command: "unrelated" }],
  [
    "the user fallback carries only a foreign disabled flag",
    true,
    { command: "unrelated", disabled: true },
  ],
  ["a user fallback is malformed", true, "{ bad"],
  [
    "the user fallback stays disabled under Pi's enabled flag",
    true,
    { command: "unrelated", enabled: false },
    "removed",
  ],
] as const) {
  cliTest(
    `project uninstall reports ${status} when ${scenario}`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-project-uninstall-fallback-",
      );
      const home = join(root, "home");
      const project = join(root, "selected");
      const environment = await registrationEnvironment(home);
      await put(join(home, ".pi", "agent", "trust.json"), {
        [project]: trusted,
      });
      const piUser = join(home, ".pi", "agent", "mcp.json");
      const userOriginal =
        fallback === undefined
          ? undefined
          : await put(
              piUser,
              typeof fallback === "string"
                ? fallback
                : { mcpServers: { rea: fallback } },
            );
      const piPath = join(project, ".pi", "mcp.json");
      const original = await put(piPath, {
        mcpServers: { rea: piRegistration },
      });

      const result = await cli.run({
        arguments: ["uninstall", "--project", project, "--json"],
        environment,
        cwd: root,
      });
      expect(result.exitCode, result.stdout).toBe(status === "removed" ? 0 : 1);
      expect(result.json).toMatchObject({
        status: status === "removed" ? "complete" : "failed",
        items: expect.arrayContaining([
          expect.objectContaining({ name: "pi", status }),
        ]),
      });
      const updated = await readFile(piPath, "utf8");
      if (status === "removed") {
        expect(JSON.parse(updated)).toEqual({ mcpServers: {} });
        expect(await readFile(`${piPath}.rea.backup`, "utf8")).toBe(original);
      } else {
        expect(updated).toBe(original);
        await expect(readFile(`${piPath}.rea.backup`)).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      if (userOriginal !== undefined)
        expect(await readFile(piUser, "utf8")).toBe(userOriginal);
    },
  );
}

for (const scope of ["outside", "user"] as const) {
  cliTest.skipIf(process.platform === "win32")(
    `project uninstall refuses a registration symlink to the ${scope} configuration`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-project-uninstall-link-");
      const home = join(root, "home");
      const project = join(root, "selected");
      const external =
        scope === "outside"
          ? join(root, "elsewhere", "opencode.json")
          : join(home, ".config", "opencode", "opencode.json");
      const environment = await registrationEnvironment(home);
      const original = await put(external, {
        mcp: { servers: { rea: openCodeRegistration } },
      });
      await mkdir(project);
      const link = join(project, "opencode.json");
      await symlink(external, link);

      const result = await cli.run({
        arguments: ["uninstall", "--project", project, "--json"],
        environment,
        cwd: root,
      });
      expect(result.exitCode, result.stdout).toBe(1);
      expect(result.json).toMatchObject({
        status: "failed",
        items: expect.arrayContaining([
          expect.objectContaining({
            name: "opencode",
            status: "failed",
            detail: expect.stringContaining(
              scope === "outside"
                ? "outside the project directory"
                : "aliases user configuration",
            ),
          }),
        ]),
      });
      expect(await readFile(external, "utf8")).toBe(original);
      await expect(readFile(`${link}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
}

for (const aliasedClient of ["opencode", "pi"] as const) {
  cliTest(
    `project uninstall ignores an unrelated ${aliasedClient} user alias`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-project-uninstall-unrelated-alias-",
      );
      const home = join(root, "home");
      const project = join(root, "selected");
      const piDirectory = join(project, ".pi");
      const piPath = join(piDirectory, "mcp.json");
      const openCodePath = join(project, "opencode.json");
      const alias = aliasedClient === "pi" ? piPath : openCodePath;
      const selected = aliasedClient === "pi" ? openCodePath : piPath;
      const environment = await registrationEnvironment(
        home,
        aliasedClient === "pi"
          ? { PI_CODING_AGENT_DIR: piDirectory }
          : { OPENCODE_CONFIG: openCodePath },
      );
      const original = await put(
        alias,
        aliasedClient === "pi"
          ? { mcpServers: { rea: { command: "unrelated" } } }
          : { mcp: { servers: { peer: openCodePeer } } },
      );
      const run = () =>
        cli.run({
          arguments: ["uninstall", "--project", project, "--json"],
          environment,
          cwd: root,
        });
      const noOp = await run();
      expect(noOp.exitCode, noOp.stdout).toBe(0);
      if (aliasedClient === "opencode")
        await put(join(home, ".pi", "agent", "trust.json"), {
          [project]: true,
        });
      const selectedOriginal = await put(
        selected,
        aliasedClient === "pi"
          ? { mcp: { servers: { rea: openCodeRegistration } } }
          : { mcpServers: { rea: piRegistration } },
      );
      const removed = await run();
      expect(removed.exitCode, removed.stdout).toBe(0);
      expect(removed.json).toMatchObject({
        status: "complete",
        items: expect.arrayContaining([
          expect.objectContaining({
            configuration_path: selected,
            status: "removed",
          }),
        ]),
      });
      expect(await readFile(`${selected}.rea.backup`, "utf8")).toBe(
        selectedOriginal,
      );
      expect(await readFile(alias, "utf8")).toBe(original);
      await expect(readFile(`${alias}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
}

cliTest(
  "project uninstall removes an owned launcher with invalid REA environment settings",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-project-uninstall-invalid-owned-",
    );
    const environment = await registrationEnvironment(join(root, "home"));
    const selected = join(root, "selected");
    const configuration = join(selected, "opencode.json");
    const original = await put(configuration, {
      mcp: {
        servers: {
          rea: {
            ...openCodeRegistration,
            environment: { REA_GHIDRA_STARTUP_TIMEOUT_MS: "bad" },
          },
          peer: openCodePeer,
        },
      },
    });

    const result = await cli.run({
      arguments: ["uninstall", "--project", selected, "--json"],
      environment,
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({ name: "opencode", status: "removed" }),
      ]),
    });
    expect(JSON.parse(await readFile(configuration, "utf8"))).toEqual({
      mcp: { servers: { peer: openCodePeer } },
    });
    expect(await readFile(`${configuration}.rea.backup`, "utf8")).toBe(
      original,
    );
  },
);

for (const { label, entry, permitsRemoval } of [
  { label: "no fallback", entry: undefined, permitsRemoval: true },
  {
    label: "a foreign local fallback",
    entry: openCodePeer,
    permitsRemoval: false,
  },
  {
    label: "an enabled remote fallback",
    entry: openCodeRemote,
    permitsRemoval: false,
  },
  {
    label: "a disabled remote fallback",
    entry: { ...openCodeRemote, disabled: true },
    permitsRemoval: true,
  },
  {
    label: "a remote fallback with malformed activation",
    entry: { ...openCodeRemote, disabled: "true" },
    permitsRemoval: false,
  },
]) {
  cliTest(
    permitsRemoval
      ? `project uninstall removes all owned files with ${label}`
      : `project uninstall preserves the whole selected set when removal would expose ${label}`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-project-uninstall-multi-file-",
      );
      const environment = await registrationEnvironment(join(root, "home"));
      const selected = join(root, "selected");
      const firstPath = join(selected, "opencode.json");
      const secondPath = join(selected, "opencode.jsonc");
      const first = await put(firstPath, {
        mcp: { servers: { rea: openCodeRegistration, first: openCodePeer } },
      });
      const second = await put(secondPath, {
        mcp: { servers: { rea: openCodeRegistration, second: openCodePeer } },
      });
      const lowerPath = join(root, "opencode.json");
      const lower =
        entry === undefined
          ? undefined
          : await put(lowerPath, { mcp: { servers: { rea: entry } } });
      const run = () =>
        cli.run({
          arguments: ["uninstall", "--project", selected, "--json"],
          environment,
          cwd: root,
        });

      const result = await run();
      if (!permitsRemoval) {
        expect(result.exitCode, result.stdout).toBe(1);
        expect(result.json).toMatchObject({ status: "failed" });
        expect(await readFile(firstPath, "utf8")).toBe(first);
        expect(await readFile(secondPath, "utf8")).toBe(second);
        expect(await readFile(lowerPath, "utf8")).toBe(lower);
        await expect(readFile(`${firstPath}.rea.backup`)).rejects.toMatchObject(
          {
            code: "ENOENT",
          },
        );
        await expect(
          readFile(`${secondPath}.rea.backup`),
        ).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.json).toMatchObject({
        status: "complete",
        items: expect.arrayContaining([
          expect.objectContaining({
            name: "opencode",
            status: "removed",
            actions: expect.arrayContaining([
              expect.objectContaining({
                configuration_path: firstPath,
                status: "removed",
              }),
              expect.objectContaining({
                configuration_path: secondPath,
                status: "removed",
              }),
            ]),
          }),
        ]),
      });
      if (lower !== undefined)
        expect(await readFile(lowerPath, "utf8")).toBe(lower);
      expect(JSON.parse(await readFile(firstPath, "utf8"))).toEqual({
        mcp: { servers: { first: openCodePeer } },
      });
      expect(JSON.parse(await readFile(secondPath, "utf8"))).toEqual({
        mcp: { servers: { second: openCodePeer } },
      });
      expect(await readFile(`${firstPath}.rea.backup`, "utf8")).toBe(first);
      expect(await readFile(`${secondPath}.rea.backup`, "utf8")).toBe(second);
      expect((await run()).exitCode).toBe(0);
    },
  );
}

cliTest(
  "project uninstall removes an owned Copilot CLI project registration below a malformed ancestor",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-project-uninstall-",
    );
    const repository = join(root, "repository");
    const project = join(repository, "child");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(project);
    const malformed = join(repository, ".mcp.json");
    await writeFile(malformed, "{");
    const path = join(project, ".mcp.json");
    const peer = { type: "local", command: "unrelated", args: ["mcp"] };
    const original = await put(path, {
      rea: {
        type: "local",
        command: "npx",
        args: ["-y", "rea-agents", "mcp"],
        tools: ["*"],
      },
      peer,
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(join(root, "home")),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "copilot_cli",
          status: "removed",
          configuration_path: path,
        }),
      ]),
    });
    expect(await readFile(malformed, "utf8")).toBe("{");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ peer });
    // The project parser, not the user parser, confirms the row is gone: the
    // user parser sees an empty server table in a bare server map either way.
    const readback = parseClientConfiguration(
      await readFile(path, "utf8"),
      "copilot_cli_project",
    );
    if (!readback.ok) throw Error("project readback failed to parse");
    expect(readback.value.servers).toEqual({ peer });
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
  },
);

for (const copilotInstalled of [false, true]) {
  cliTest(
    copilotInstalled
      ? "project uninstall removes a shared .mcp.json registration when Copilot evidence exists"
      : "project uninstall leaves a shared .mcp.json registration without Copilot evidence",
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-copilot-shared-project-uninstall-",
      );
      const home = join(root, "home");
      const project = join(root, "repository");
      await mkdir(join(project, ".git"), { recursive: true });
      if (copilotInstalled)
        await mkdir(join(home, ".copilot"), { recursive: true });
      const path = join(project, ".mcp.json");
      const peer = { type: "local", command: "unrelated", args: ["mcp"] };
      const original = await put(path, {
        mcpServers: {
          rea: {
            type: "local",
            command: "npx",
            args: ["-y", "rea-agents", "mcp"],
            tools: ["*"],
          },
          peer,
        },
      });
      const result = await cli.run({
        arguments: ["uninstall", "--project", project, "--json"],
        environment: await registrationEnvironment(home),
        cwd: root,
      });
      expect(result.exitCode, result.stdout).toBe(0);
      if (!copilotInstalled) {
        // A shared .mcp.json may belong to another client; without
        // Copilot-specific evidence its registration is not Copilot's to remove.
        expect(result.json).toMatchObject({ status: "complete" });
        expect(result.json).not.toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({ name: "copilot_cli" }),
          ]),
        });
        expect(await readFile(path, "utf8")).toBe(original);
        await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      expect(result.json).toMatchObject({
        status: "complete",
        items: expect.arrayContaining([
          expect.objectContaining({
            name: "copilot_cli",
            status: "removed",
            configuration_path: path,
          }),
        ]),
      });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        mcpServers: { peer },
      });
      expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    },
  );
}

cliTest(
  "project uninstall surfaces a malformed selected Copilot source",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-malformed-local-uninstall-",
    );
    const home = join(root, "home");
    const project = join(root, "repository");
    await mkdir(join(project, ".git"), { recursive: true });
    await mkdir(join(home, ".copilot"), { recursive: true });
    const malformed = join(project, ".github", "mcp.json");
    await mkdir(join(project, ".github"), { recursive: true });
    await writeFile(malformed, "{");
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.json).toMatchObject({
      status: "failed",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "copilot_cli",
          status: "failed",
          configuration_path: malformed,
        }),
      ]),
    });
    expect(await readFile(malformed, "utf8")).toBe("{");
  },
);

cliTest(
  "project uninstall does not treat an invalid Copilot row as fallback",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-invalid-fallback-uninstall-",
    );
    const home = join(root, "home");
    const project = join(root, "repository");
    await mkdir(join(project, ".git"), { recursive: true });
    const registration = {
      type: "local",
      command: "npx",
      args: ["-y", "rea-agents", "mcp"],
      tools: ["*"],
    };
    await put(join(home, ".copilot", "mcp-config.json"), {
      mcpServers: {
        rea: { type: "local", command: "foreign", args: ["mcp"] },
      },
    });
    const ownedPath = join(project, ".github", "mcp.json");
    const ownedOriginal = await put(ownedPath, {
      mcpServers: { rea: registration },
    });
    await put(join(project, ".mcp.json"), {
      mcpServers: {
        rea: { type: "bogus", command: "other", disabled: true },
      },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.json).toMatchObject({ status: "failed" });
    expect(await readFile(ownedPath, "utf8")).toBe(ownedOriginal);
    await expect(readFile(`${ownedPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

cliTest(
  "project uninstall ignores a load-invalid Copilot user row as fallback",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-invalid-user-uninstall-",
    );
    const home = join(root, "home");
    const project = join(root, "repository");
    await mkdir(join(project, ".git"), { recursive: true });
    const userOriginal = await put(join(home, ".copilot", "mcp-config.json"), {
      mcpServers: {
        rea: {
          type: "local",
          command: "foreign",
          args: ["mcp"],
          tools: "*",
        },
      },
    });
    const ownedPath = join(project, ".github", "mcp.json");
    await put(ownedPath, {
      mcpServers: {
        rea: {
          type: "local",
          command: "npx",
          args: ["-y", "rea-agents", "mcp"],
          tools: ["*"],
        },
      },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({ status: "complete" });
    expect(
      JSON.parse(await readFile(ownedPath, "utf8")).mcpServers.rea,
    ).toBeUndefined();
    expect(
      await readFile(join(home, ".copilot", "mcp-config.json"), "utf8"),
    ).toBe(userOriginal);
  },
);

cliTest(
  "project uninstall removes a load-invalid owned Copilot row over a foreign fallback",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-invalid-owned-uninstall-",
    );
    const home = join(root, "home");
    const project = join(root, "repository");
    await mkdir(join(project, ".git"), { recursive: true });
    const userOriginal = await put(join(home, ".copilot", "mcp-config.json"), {
      mcpServers: {
        rea: { type: "local", command: "foreign", args: ["mcp"] },
      },
    });
    const ownedPath = join(project, ".github", "mcp.json");
    await put(ownedPath, {
      mcpServers: {
        rea: {
          type: "local",
          command: "npx",
          args: ["-y", "rea-agents", "mcp"],
          tools: "*",
        },
      },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({ status: "complete" });
    expect(
      JSON.parse(await readFile(ownedPath, "utf8")).mcpServers.rea,
    ).toBeUndefined();
    expect(
      await readFile(join(home, ".copilot", "mcp-config.json"), "utf8"),
    ).toBe(userOriginal);
  },
);

cliTest(
  "project uninstall ignores a dangling Copilot profile link as evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-dangling-evidence-uninstall-",
    );
    const home = join(root, "home");
    const project = join(root, "repository");
    await mkdir(join(project, ".git"), { recursive: true });
    await mkdir(home, { recursive: true });
    await symlink(join(root, "missing-copilot"), join(home, ".copilot"));
    const path = join(project, ".mcp.json");
    const original = await put(path, {
      mcpServers: {
        rea: {
          type: "local",
          command: "npx",
          args: ["-y", "rea-agents", "mcp"],
          tools: ["*"],
        },
      },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({ status: "complete" });
    expect(result.json).not.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ name: "copilot_cli" }),
      ]),
    });
    expect(await readFile(path, "utf8")).toBe(original);
  },
);

cliTest(
  "project uninstall uses repository-root Copilot evidence for a selected child",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-copilot-child-project-uninstall-",
    );
    const home = join(root, "home");
    const repository = join(root, "repository");
    const child = join(repository, "packages", "child");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(child, { recursive: true });
    const peer = { type: "local", command: "unrelated", args: ["mcp"] };
    const rootPath = join(repository, ".github", "mcp.json");
    const rootOriginal = await put(rootPath, {
      mcpServers: { peer },
    });
    const childPath = join(child, ".mcp.json");
    const childOriginal = await put(childPath, {
      mcpServers: {
        rea: {
          type: "local",
          command: "npx",
          args: ["-y", "rea-agents", "mcp"],
          tools: ["*"],
        },
        peer,
      },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", child, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "copilot_cli",
          status: "removed",
          configuration_path: childPath,
        }),
      ]),
    });
    expect(JSON.parse(await readFile(childPath, "utf8"))).toEqual({
      mcpServers: { peer },
    });
    expect(await readFile(`${childPath}.rea.backup`, "utf8")).toBe(
      childOriginal,
    );
    expect(await readFile(rootPath, "utf8")).toBe(rootOriginal);
    await expect(readFile(`${rootPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

cliTest(
  "project uninstall removes an owned Antigravity workspace registration from .agents/mcp_config.json",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-antigravity-project-uninstall-",
    );
    const home = join(root, "home");
    const repository = join(root, "repository");
    const project = join(repository, "packages", "child");
    await mkdir(join(repository, ".git"), { recursive: true });
    const ancestorPath = join(repository, ".agents", "mcp_config.json");
    const peer = { command: "unrelated", args: ["mcp"] };
    const ancestorOriginal = await put(ancestorPath, {
      mcpServers: { peer },
    });
    const childPath = join(project, ".agents", "mcp_config.json");
    const childOriginal = await put(childPath, {
      mcpServers: {
        rea: {
          command: "npx",
          args: ["-y", "rea-agents", "mcp"],
        },
        peer,
      },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "antigravity",
          status: "removed",
          configuration_path: childPath,
        }),
      ]),
    });
    expect(JSON.parse(await readFile(childPath, "utf8"))).toEqual({
      mcpServers: { peer },
    });
    expect(await readFile(`${childPath}.rea.backup`, "utf8")).toBe(
      childOriginal,
    );
    expect(await readFile(ancestorPath, "utf8")).toBe(ancestorOriginal);
    await expect(readFile(`${ancestorPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

cliTest(
  "project uninstall removes the rea row from the selected Amp workspace settings",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-amp-project-uninstall-");
    const home = join(root, "home");
    const project = join(root, "selected");
    await mkdir(join(project, ".git"), { recursive: true });
    const workspace = join(project, ".amp", "settings.json");
    const peer = { command: "unrelated", args: ["mcp"] };
    const original = await put(workspace, {
      "amp.mcpServers": {
        rea: { command: "npx", args: ["-y", "rea-agents", "mcp"] },
        peer,
      },
    });

    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(home),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "amp",
          status: "removed",
          configuration_path: workspace,
        }),
      ]),
    });
    expect(JSON.parse(await readFile(workspace, "utf8"))).toEqual({
      "amp.mcpServers": { peer },
    });
    expect(await readFile(`${workspace}.rea.backup`, "utf8")).toBe(original);
  },
);

cliTest(
  "project uninstall removes owned Devin entries from the selected project's .devin files (#15041)",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-project-uninstall-devin-");
    const project = join(root, "project");
    await mkdir(join(project, ".git"), { recursive: true });
    const devinRegistration = {
      command: "npx",
      args: ["-y", "rea-agents", "mcp"],
    };
    const peer = { command: "unrelated", args: ["mcp"] };
    const sharedPath = join(project, ".devin", "mcp_config.json");
    const localPath = join(project, ".devin", "mcp_config.local.json");
    const shared = await put(sharedPath, {
      mcpServers: { rea: devinRegistration, peer },
    });
    const local = await put(localPath, {
      mcpServers: { rea: devinRegistration },
    });
    const result = await cli.run({
      arguments: ["uninstall", "--project", project, "--json"],
      environment: await registrationEnvironment(join(root, "home")),
      cwd: root,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({ name: "devin", status: "removed" }),
      ]),
    });
    expect(JSON.parse(await readFile(sharedPath, "utf8"))).toEqual({
      mcpServers: { peer },
    });
    expect(JSON.parse(await readFile(localPath, "utf8"))).toEqual({
      mcpServers: {},
    });
    expect(await readFile(`${sharedPath}.rea.backup`, "utf8")).toBe(shared);
    expect(await readFile(`${localPath}.rea.backup`, "utf8")).toBe(local);
  },
);
