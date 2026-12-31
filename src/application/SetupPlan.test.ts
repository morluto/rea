import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { CURRENT_ENTRYPOINT_PATH } from "../process/CurrentEntrypointPath.js";
import { currentClientRegistrationCommand } from "./ClientRegistrationIdentity.js";
import { runDoctor } from "./Doctor.js";
import { createDoctorHostFixture } from "./Doctor.fixture.js";
import { FakeSetupHost } from "./Setup.fixture.js";
import { readClientRegistrationStatuses } from "./ClientRegistrationStatus.js";
import { discoverSetupState } from "./SetupPlan.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../tests/support/workspace/workspaceFixture.js";
import { supportedClientRegistrationProfile } from "../../tests/fixtures/clientRegistrationProfile.js";

const command = currentClientRegistrationCommand();

const pathInside = (root: string, ...parts: string[]): string => {
  const candidate = resolve(root, ...parts);
  const displacement = relative(root, candidate);
  if (
    displacement === ".." ||
    displacement.startsWith(`..${sep}`) ||
    isAbsolute(displacement)
  )
    throw new TypeError("temporary path escaped its workspace");
  return candidate;
};

const symlinkTarget = (entrypoint: string): string => {
  const target = resolve(entrypoint);
  const directory = resolve(dirname(target));
  if (!target.startsWith(`${directory}${sep}`))
    throw new TypeError("entrypoint escaped its directory");
  return target;
};

const setupHome = async (server?: object) => {
  const workspace = await createTestWorkspace("rea-setup-plan-");
  onTestFinished(() => removeTestWorkspace(workspace.root));
  const inside = (...parts: string[]) => pathInside(workspace.root, ...parts);
  const configPath = inside(".cursor", "mcp.json");
  await mkdir(inside(".cursor"));
  await writeFile(
    configPath,
    JSON.stringify({ mcpServers: server === undefined ? {} : { rea: server } }),
  );
  return {
    inside,
    cursor: {
      name: "cursor",
      registrationProfile: supportedClientRegistrationProfile("cursor"),
      configPath,
    } as const,
    registrations: (entrypoint?: string) =>
      readClientRegistrationStatuses(inside("."), entrypoint, {
        platform: HOST_PLATFORM.platform,
        environment: {},
      }),
  };
};

type Registrations = Awaited<ReturnType<typeof readClientRegistrationStatuses>>;

const doctorFor = (registrations: Registrations) =>
  runDoctor(
    undefined,
    createDoctorHostFixture({ clientRegistrations: async () => registrations }),
  );

const discover = (
  clients: FakeSetupHost["clients"],
  initialDoctor: Awaited<ReturnType<typeof doctorFor>>,
) => {
  const host = new FakeSetupHost();
  host.clients = clients;
  return discoverSetupState({
    host,
    providerConfigured: true,
    forceHopperInstall: false,
    proposeHopper: false,
    initialDoctor,
  });
};

it.skipIf(process.platform === "win32")(
  "retains doctor ownership observations when a launcher alias becomes unavailable before discovery",
  async () => {
    const entrypoint = CURRENT_ENTRYPOINT_PATH;
    if (entrypoint === undefined)
      throw new Error("Missing current REA entrypoint");
    const root = await createTestWorkspace("rea-plan-command-identity-");
    onTestFinished(() => removeTestWorkspace(root.root));
    const alias = pathInside(root.root, "alias.mjs");
    await symlink(symlinkTarget(entrypoint), alias);
    const home = await setupHome({
      command: process.execPath,
      args: [alias, "mcp"],
    });
    const registrations = await home.registrations(entrypoint);
    expect(registrations).toEqual([
      expect.objectContaining({ client: "cursor", state: "aligned" }),
    ]);
    const initialDoctor = await doctorFor(registrations);
    expect(initialDoctor.identity?.registrations).toEqual([
      expect.objectContaining({ command_identity: "owned" }),
    ]);
    await rm(alias);
    const discovery = await discover([home.cursor], initialDoctor);
    expect(discovery.defaultClientIds).toEqual(["cursor"]);
    expect(discovery.clientStates).toEqual([
      expect.objectContaining({ configured: true, status: "configured" }),
    ]);
  },
);

it.each([
  {
    launcher: {
      command: command[0]!,
      args: command.slice(1),
      startup_timeout_sec: 0,
    },
    state: "invalid",
    identity: "owned",
    status: "invalid",
  },
  {
    launcher: { command: "./rea", args: ["mcp"] },
    state: "unknown",
    identity: "unknown",
    status: "unknown",
  },
  {
    launcher: { command: "other", args: ["serve"] },
    state: "stale",
    identity: "foreign",
    status: "foreign",
  },
] as const)(
  "keeps $identity launcher ownership separate from $state readiness",
  async ({ launcher, state, identity, status }) => {
    const home = await setupHome(launcher);
    const registrations = await home.registrations();
    expect(registrations).toEqual([
      expect.objectContaining({ state, command_identity: identity }),
    ]);
    const discovery = await discover(
      [home.cursor],
      await doctorFor(registrations),
    );
    expect(discovery.defaultClientIds).toEqual([]);
    expect(discovery.clientStates).toEqual([
      expect.objectContaining({
        detected: true,
        status,
        configured: false,
        remediation: registrations[0]!.remediation,
      }),
    ]);
    expect(discovery.pickerClientIds).toEqual([]);
  },
);

it("offers detected missing and manual clients without treating absent launcher identity as unknown readiness", async () => {
  const home = await setupHome();
  const grokbotPath = home.inside(".grokbot");
  await mkdir(grokbotPath);
  const registrations = await home.registrations();
  expect(registrations).toEqual([
    expect.objectContaining({
      client: "cursor",
      state: "missing",
      command_identity: "unknown",
    }),
    expect.objectContaining({
      client: "grok_bot",
      state: "manual",
      command_identity: "unknown",
    }),
  ]);
  const clients: FakeSetupHost["clients"] = [
    home.cursor,
    {
      name: "grok_bot",
      registrationProfile: supportedClientRegistrationProfile("grok_bot"),
      configPath: grokbotPath,
      format: "unsupported",
    },
  ];
  const discovery = await discover(clients, await doctorFor(registrations));
  expect(discovery.defaultClientIds).toEqual([]);
  expect(discovery.clientStates).toEqual(
    clients.map((client) =>
      expect.objectContaining({
        client,
        status: "needs_configuration",
        configured: false,
      }),
    ),
  );
});
