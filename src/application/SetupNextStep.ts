import type {
  ClientConfigurationResult,
  SetupClientState,
  SetupDoctorSummary,
  SetupOptions,
  SetupResult,
} from "./SetupTypes.js";
import { NATIVE_ANALYSIS_PROVIDER_IDS } from "../domain/providerSelection.js";
import { clientDisplayName } from "./SupportedClients.js";

export interface SetupNextStep {
  readonly action: "restart_clients" | "open_clients" | "connect_client";
  readonly clients: readonly string[];
  readonly message: string;
  readonly exampleRequest?: string;
  readonly addAnalysisTool?: string;
}

export interface SetupAnalysisTools {
  readonly platform: NodeJS.Platform;
  readonly offerHopper: boolean;
}

export const addAnalysisToolMessage = (tools: SetupAnalysisTools): string => {
  if (tools.offerHopper)
    return "To look inside compiled programs, add Hopper (its free demo mode works with REA) or Ghidra: rea.tools/get-started/#native. You can ask your agent to set it up.";
  const programs =
    tools.platform === "win32"
      ? "programs such as .exe files"
      : "compiled programs";
  return `To look inside ${programs}, add Ghidra, a free tool that turns compiled programs into readable code: rea.tools/get-started/#ghidra. You can ask your agent to set it up.`;
};

export const SETUP_EXAMPLE_REQUEST =
  "Use REA to find out how [a feature] works in [an app on this computer].";

export const humanList = (
  values: readonly string[],
  type: "conjunction" | "disjunction" = "conjunction",
): string => new Intl.ListFormat("en", { type }).format(values);

export const changedSetupClients = (
  clients: Readonly<Record<string, ClientConfigurationResult>>,
): readonly string[] =>
  Object.entries(clients)
    .filter(([, client]) => client.status === "configured")
    .map(([id]) => id);

export const readySetupClients = (
  clients: Readonly<Record<string, ClientConfigurationResult>>,
  doctor: SetupDoctorSummary,
): readonly string[] => [
  ...new Set([
    ...(doctor.identity?.registrations ?? [])
      .filter(({ state }) => state === "aligned")
      .map(({ client }) => client),
    ...changedSetupClients(clients),
  ]),
];

export const connectableClientIds = (
  clientStates: readonly SetupClientState[],
): readonly string[] =>
  clientStates
    .filter(
      ({ client, detected, status }) =>
        detected &&
        status === "needs_configuration" &&
        client.format !== "unsupported" &&
        client.configPathError === undefined,
    )
    .map(({ client }) => client.name);

type SetupPlanOptions = Pick<
  SetupOptions,
  "installSkill" | "toolPack" | "toolFamilies" | "toolCatalogProfile"
>;

const setupPlanFlags = (options: SetupPlanOptions): readonly string[] => [
  ...(options.installSkill === false ? ["--skill=false"] : []),
  ...(options.toolPack === undefined || options.toolPack === "choose"
    ? []
    : [`--tool-pack ${options.toolPack}`]),
  ...(options.toolFamilies === undefined
    ? []
    : [`--tool-families ${options.toolFamilies.replaceAll(/\s/gu, "")}`]),
  ...(options.toolCatalogProfile === undefined
    ? []
    : [`--tool-catalog-profile ${options.toolCatalogProfile}`]),
];

const agentChoiceAdvice = (
  clientStates: readonly SetupClientState[],
  connectable: readonly string[],
  cliInvocation: string,
  plan?: SetupPlanOptions,
): string => {
  const setupFor = (clientIds: readonly string[]): string =>
    [
      `${cliInvocation} setup`,
      ...clientIds.map((id) => `--client ${id}`),
      ...setupPlanFlags(plan ?? {}),
    ].join(" ");
  const unresolved = clientStates
    .filter(
      ({ client, detected, configured }) =>
        detected &&
        !configured &&
        client.format !== "unsupported" &&
        !connectable.includes(client.name),
    )
    .map(({ client }) => client.name);
  if (connectable.length === 0 && unresolved.length === 0)
    return `Setup did not find an AI agent it can connect on this computer. Run \`${cliInvocation} setup\` in a terminal to choose one, or name it, for example \`${setupFor(["claude_code"])}\`.`;
  const names = (ids: readonly string[]) =>
    humanList(ids.map(clientDisplayName));
  const several = connectable.length > 1;
  return [
    ...(connectable.length === 0
      ? []
      : [
          `Setup found ${names(connectable)} on this computer. To connect ${several ? "them" : "it"} to REA, ${plan === undefined ? `run \`${setupFor(connectable)}\`` : `review this plan, then run \`${setupFor(connectable)} --yes\``}.`,
          ...(several
            ? ["Leave out the `--client` option of any you do not want."]
            : []),
          ...(plan === undefined
            ? []
            : [
                "An agent running setup for someone should show them the plan and ask first.",
              ]),
        ]),
    ...(unresolved.length === 0
      ? []
      : [
          `Setup ${connectable.length === 0 ? "" : "also "}found ${names(unresolved)}, but the settings there need attention first. To see why, run \`${setupFor(unresolved)} --dry-run\`.`,
        ]),
  ].join(" ");
};

export const withoutBlockedClientsAdvice = (
  selected: readonly string[],
  blocked: readonly string[],
  selection: "picker" | "named" | "all_detected",
): string => {
  const unchanged = "Setup made no changes.";
  const others = selected.filter((id) => !blocked.includes(id));
  if (others.length === 0) return unchanged;
  const names = humanList(blocked.map(clientDisplayName));
  const flags = (ids: readonly string[]): string =>
    `\`${ids.map((id) => `--client ${id}`).join(" ")}\``;
  const how =
    selection === "picker"
      ? `run setup again and leave ${names} unselected`
      : selection === "named"
        ? `run the same command without ${flags(blocked)}`
        : `run the same command without \`--all-detected\`, choosing agents with only ${flags(others)}`;
  return `${unchanged} To set up the other agents now, ${how}.`;
};

export const agentChoiceRemediation = (
  clientStates: readonly SetupClientState[],
  connectable: readonly string[],
  cliInvocation: string,
  plan: SetupPlanOptions,
): string =>
  `No AI agent was selected, so nothing was changed. ${agentChoiceAdvice(clientStates, connectable, cliInvocation, plan)}`;

export const setupNextStep = (
  result: Pick<SetupResult, "clients" | "clientStates" | "doctor">,
  cliInvocation: string,
  tools: SetupAnalysisTools | undefined,
): SetupNextStep => {
  const { doctor } = result;
  const step = clientNextStep(result, cliInvocation);
  if (
    tools === undefined ||
    doctor.availableProviders.some((id) => NATIVE_ANALYSIS_PROVIDER_IDS.has(id))
  )
    return step;
  return { ...step, addAnalysisTool: addAnalysisToolMessage(tools) };
};

const clientNextStep = (
  {
    clients,
    clientStates,
    doctor,
  }: Pick<SetupResult, "clients" | "clientStates" | "doctor">,
  cliInvocation: string,
): SetupNextStep => {
  const changed = changedSetupClients(clients);
  if (changed.length > 0) {
    const names = humanList(changed.map(clientDisplayName));
    return {
      action: "restart_clients",
      clients: changed,
      message: `Restart ${names} to load REA, then ask ${changed.length === 1 ? "it" : "one of them"} to use REA.`,
      exampleRequest: SETUP_EXAMPLE_REQUEST,
    };
  }
  const ready = readySetupClients(clients, doctor);
  if (ready.length > 0)
    return {
      action: "open_clients",
      clients: ready,
      message: `Open ${humanList(ready.map(clientDisplayName), "disjunction")} and ask it to use REA.`,
      exampleRequest: SETUP_EXAMPLE_REQUEST,
    };
  return {
    action: "connect_client",
    clients: [],
    message: `No AI agent can use REA yet. ${agentChoiceAdvice(clientStates, connectableClientIds(clientStates), cliInvocation)}`,
  };
};
