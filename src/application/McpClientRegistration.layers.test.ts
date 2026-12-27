import { expectResultValue } from "../../tests/support/expectResultValue.js";
import { registerMcpClientOnHost } from "../../tests/fixtures/mcpRegistration.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import {
  effectiveClientServer,
  parseClientConfiguration,
} from "./ClientConfigurationDocument.js";
import { ClientConfigurationPublication } from "./ClientConfigurationPublication.js";
import { mergeClientConfigurationDocuments } from "./ClientConfigurationFiles.js";
import {
  mcpClientRegistrationProfile,
  resolveMcpRegistrationClients,
  type McpRegistrationClient,
} from "./McpRegistrationCatalog.js";

let resources: ArtifactResourceScope;
beforeEach(() => {
  resources = new ArtifactResourceScope();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await resources.close();
});
const launcher = { command: "/fixture/server path", args: ["", "--mcp"] };
const write = async (path: string, value: unknown): Promise<string> => {
  await mkdir(dirname(path), { recursive: true });
  const text = `${JSON.stringify(value)}\n`;
  await writeFile(path, text);
  return text;
};
const clientFor = (
  configPath: string,
  configPaths: readonly string[],
  format: "kilo" | "opencode" = "kilo",
): Extract<McpRegistrationClient, { scope: "project" }> => ({
  id: format === "kilo" ? "kilo-code" : "opencode",
  registrationProfile: mcpClientRegistrationProfile(
    format === "kilo" ? "kilo-code" : "opencode",
  ),
  displayName: format === "kilo" ? "Kilo Code" : "OpenCode",
  configPath,
  configPaths,
  format,
  scope: "project",
  projectRoot: dirname(configPath),
  readOnlyConfigPaths: [],
});
const effective = (
  texts: readonly string[],
  format: "kilo" | "opencode" = "kilo",
) => {
  const parsed = mergeClientConfigurationDocuments(
    texts.map((text) =>
      expectResultValue(parseClientConfiguration(text, format)),
    ),
    HOST_PLATFORM.platform,
  );
  if (parsed === undefined)
    throw new Error("Fixture has no configuration documents");
  return effectiveClientServer(parsed, "rea");
};

it("retains lower Kilo disable/environment policy without copying its source into the write target", async () => {
  const root = await createTestTempDirectory("rea-registration-layer-");
  const missing = join(root, "absent", "config.json");
  const lower = join(root, "lower", "kilo.json");
  const target = join(root, "project", "kilo.json");
  const lowerText = await write(lower, {
    mcp: {
      rea: {
        type: "local",
        command: ["old"],
        enabled: false,
        environment: { LOWER: "1" },
        custom: { source: "lower" },
      },
    },
  });
  const targetDocument = {
    theme: "target",
    mcp: { peer: { type: "local", command: ["peer"] } },
  };
  const originalTarget = await write(target, targetDocument);
  const client = clientFor(target, [missing, lower, target]);
  expect(
    await registerMcpClientOnHost(client, launcher, undefined, resources),
  ).toMatchObject({ ok: true });
  const targetText = await readFile(target, "utf8");
  expect(JSON.parse(targetText)).toEqual({
    ...targetDocument,
    mcp: {
      ...targetDocument.mcp,
      rea: { type: "local", command: [launcher.command, ...launcher.args] },
    },
  });
  expect(effective([lowerText, targetText])).toMatchObject({
    command: [launcher.command, ...launcher.args],
    enabled: false,
    environment: { LOWER: "1" },
    custom: { source: "lower" },
  });
  expect(await readFile(lower, "utf8")).toBe(lowerText);
  expect(await readFile(`${target}.rea.backup`, "utf8")).toBe(originalTarget);
  await expect(readFile(`${lower}.rea.backup`, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses a higher Kilo file launcher before creating the lower selected target", async () => {
  const root = await createTestTempDirectory(
    "rea-registration-layer-conflict-",
  );
  const target = join(root, "project", "kilo.json");
  const higher = join(root, "outside-project", "kilo.json");
  const higherText = await write(higher, {
    mcp: {
      rea: { type: "local", command: ["higher-server", "higher-argument"] },
    },
  });
  const result = await registerMcpClientOnHost(
    {
      ...clientFor(target, [
        join(root, "absent", "config.json"),
        target,
        higher,
      ]),
      projectRoot: root,
    },
    launcher,
    undefined,
    resources,
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "ConfigurationError",
      message: expect.stringContaining("overrides the selected stdio launcher"),
    },
  });
  await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(dirname(target))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(higher, "utf8")).toBe(higherText);
  await expect(readFile(`${higher}.rea.backup`, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each(["kilo", "opencode"] as const)(
  "reports the retained backup when a higher %s layer invalidates publication",
  async (format) => {
    const root = await createTestTempDirectory(
      "rea-registration-layer-readback-",
    );
    const project = join(root, "project");
    const target = join(
      project,
      format === "kilo" ? "kilo.json" : "opencode.jsonc",
    );
    const higher =
      format === "kilo"
        ? join(root, "higher", "kilo.json")
        : join(project, ".opencode", "opencode.json");
    const original = await write(target, {
      theme: "target",
      ...(format === "opencode" ? { mcp: { servers: {} } } : {}),
    });
    const higherRow = { type: "local", command: ["higher-server"] };
    const higherDocument = {
      mcp:
        format === "kilo"
          ? { rea: higherRow }
          : { servers: { rea: higherRow } },
    };
    let client: McpRegistrationClient;
    if (format === "kilo") client = clientFor(target, [target, higher]);
    else {
      const selected = await resolveMcpRegistrationClients(
        {
          agents: ["opencode"],
          global: false,
          home: join(root, "home"),
          cwd: project,
          platform: HOST_PLATFORM.platform,
          environment: {},
        },
        resources,
      );
      if (!selected.ok) throw selected.error;
      const [projectClient] = selected.value;
      if (projectClient === undefined)
        throw new Error("OpenCode project was not selected");
      client = projectClient;
    }
    const publish = ClientConfigurationPublication.write;
    let higherText: string | undefined;
    vi.spyOn(ClientConfigurationPublication, "write").mockImplementation(
      async (...args) => {
        const publication = await publish(...args);
        higherText = await write(higher, higherDocument);
        return publication;
      },
    );
    const result = await registerMcpClientOnHost(
      client,
      launcher,
      undefined,
      resources,
    );
    if (result.ok)
      throw new Error("Registration should refuse the changed launcher");
    const backup = `${target}.rea.backup`;
    expect(result.error.message).toContain(
      "overrides the selected stdio launcher",
    );
    expect(
      projectAnalysisError(result.error).details?.diagnostics,
    ).toMatchObject({
      settings_path: target,
      backup_path: backup,
      ...(format === "opencode" ? { override_path: higher } : {}),
    });
    expect(await readFile(target, "utf8")).toBe(original);
    expect(await readFile(backup, "utf8")).toBe(original);
    expect(await readFile(higher, "utf8")).toBe(higherText);
  },
);

it("refuses a conflicting KILO_CONFIG_CONTENT launcher without mutating the inline source or creating a target", async () => {
  const root = await createTestTempDirectory(
    "rea-registration-inline-conflict-",
  );
  const target = join(root, "project", "kilo.json");
  const inline = {
    origin: "KILO_CONFIG_CONTENT",
    documents: [
      expectResultValue(
        parseClientConfiguration(
          '{"mcp":{"rea":{"type":"local","command":["inline-server"]}}}',
          "kilo",
        ),
      ),
    ],
  } as const;
  const beforeInline = structuredClone(inline);
  const result = await registerMcpClientOnHost(
    {
      ...clientFor(target, [target]),
      projectRoot: root,
      inlineConfiguration: inline,
    },
    launcher,
    undefined,
    resources,
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "ConfigurationError",
      diagnostics: { inline_origin: "KILO_CONFIG_CONTENT" },
    },
  });
  await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(dirname(target))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(inline).toEqual(beforeInline);
});

it("retains harmless higher file and inline metadata as read-only inherited facts", async () => {
  const root = await createTestTempDirectory(
    "rea-registration-higher-metadata-",
  );
  const target = join(root, "project", "kilo.json");
  const higher = join(root, "outside-project", "kilo.json");
  const own = {
    type: "local",
    command: ["old"],
    enabled: true,
    environment: { OWN: "1" },
    custom: { own: true },
  };
  const targetDocument = {
    theme: "target",
    mcp: { rea: own, peer: { command: ["peer"] } },
  };
  await write(target, targetDocument);
  const higherText = await write(higher, {
    mcp: {
      rea: {
        enabled: false,
        environment: { HIGHER: "1" },
        custom: { higher: true },
      },
    },
  });
  const inlineText =
    '{"mcp":{"rea":{"environment":{"INLINE":"1"},"custom":{"inline":true}}}}';
  const inline = {
    origin: "KILO_CONFIG_CONTENT",
    documents: [
      expectResultValue(parseClientConfiguration(inlineText, "kilo")),
    ],
  } as const;
  const beforeInline = structuredClone(inline);
  const client = {
    ...clientFor(target, [target, higher]),
    inlineConfiguration: inline,
  };
  expect(
    await registerMcpClientOnHost(client, launcher, undefined, resources),
  ).toMatchObject({ ok: true });
  const targetText = await readFile(target, "utf8");
  expect(JSON.parse(targetText)).toEqual({
    ...targetDocument,
    mcp: {
      ...targetDocument.mcp,
      rea: { ...own, command: [launcher.command, ...launcher.args] },
    },
  });
  expect(effective([targetText, higherText, inlineText])).toMatchObject({
    command: [launcher.command, ...launcher.args],
    enabled: false,
    environment: { OWN: "1", HIGHER: "1", INLINE: "1" },
    custom: { own: true, higher: true, inline: true },
  });
  expect(await readFile(higher, "utf8")).toBe(higherText);
  expect(inline).toEqual(beforeInline);
});

it("writes a complete OpenCode V2 row while leaving the lower policy file intact", async () => {
  const root = await createTestTempDirectory(
    "rea-registration-native-dialect-",
  );
  const lower = join(root, "lower", "opencode.json");
  const target = join(root, "project", "opencode.json");
  const lowerText = await write(lower, {
    mcp: {
      servers: {
        rea: {
          type: "local",
          command: ["old"],
          disabled: true,
          environment: { LOWER: "1" },
        },
      },
    },
  });
  const peer = { type: "local", command: ["peer"] };
  await write(target, { mcp: { peer } });
  expect(
    await registerMcpClientOnHost(
      clientFor(target, [lower, target], "opencode"),
      launcher,
      undefined,
      resources,
    ),
  ).toMatchObject({ ok: true });
  const targetText = await readFile(target, "utf8");
  expect(JSON.parse(targetText)).toEqual({
    mcp: {
      peer,
      servers: {
        rea: {
          type: "local",
          command: [launcher.command, ...launcher.args],
          disabled: false,
        },
      },
    },
  });
  expect(effective([lowerText, targetText], "opencode")).toEqual({
    type: "local",
    command: [launcher.command, ...launcher.args],
    disabled: false,
  });
  expect(await readFile(lower, "utf8")).toBe(lowerText);
});

it("publishes through the last repeated target layer without copying intervening read-only policy", async () => {
  const root = await createTestTempDirectory(
    "rea-registration-repeated-layer-",
  );
  const target = join(root, "selected", "kilo.json");
  const middle = join(root, "middle", "kilo.json");
  const targetDocument = {
    theme: "target",
    mcp: { peer: { command: ["peer"] } },
  };
  const originalTarget = await write(target, targetDocument);
  const middleText = await write(middle, {
    mcp: {
      rea: {
        type: "local",
        command: ["middle-old"],
        enabled: false,
        environment: { MIDDLE: "1" },
        custom: { readOnly: true },
      },
    },
  });
  const result = await registerMcpClientOnHost(
    clientFor(target, [target, middle, target]),
    launcher,
    undefined,
    resources,
  );
  expect(result).toMatchObject({ ok: true, value: { status: "configured" } });
  const targetText = await readFile(target, "utf8");
  expect(JSON.parse(targetText)).toEqual({
    ...targetDocument,
    mcp: {
      ...targetDocument.mcp,
      rea: { type: "local", command: [launcher.command, ...launcher.args] },
    },
  });
  expect(effective([targetText, middleText, targetText])).toMatchObject({
    command: [launcher.command, ...launcher.args],
    enabled: false,
    environment: { MIDDLE: "1" },
    custom: { readOnly: true },
  });
  expect(await readFile(middle, "utf8")).toBe(middleText);
  expect(await readFile(`${target}.rea.backup`, "utf8")).toBe(originalTarget);
  await expect(readFile(`${middle}.rea.backup`, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});
