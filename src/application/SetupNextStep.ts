import type {
  ClientConfigurationResult,
  SetupDoctorSummary,
} from "./SetupTypes.js";
import { NATIVE_ANALYSIS_PROVIDER_IDS } from "../domain/providerSelection.js";
import { SUPPORTED_CLIENT_DEFINITIONS } from "./SupportedClients.js";

/**
 * What the person does after a ready setup, decided once for every adapter.
 * `clients` holds setup IDs; `message` is plain words an agent can relay, and
 * `exampleRequest` is a first request to suggest once an agent can use REA.
 * `addAnalysisTool` is present only when no native analysis tool is ready.
 */
export interface SetupNextStep {
  readonly action: "restart_clients" | "open_clients" | "connect_client";
  readonly clients: readonly string[];
  readonly message: string;
  readonly exampleRequest?: string;
  readonly addAnalysisTool?: string;
}

/**
 * How to add a native analysis tool, in plain words, pointing at the guide
 * section for this operating system. Hopper does not run on Windows.
 */
export const addAnalysisToolMessage = (platform: NodeJS.Platform): string =>
  platform === "win32"
    ? "To look inside programs such as .exe files, add Ghidra, a free tool that turns compiled programs into readable code: rea.tools/get-started/#ghidra. You can ask your agent to set it up."
    : "To look inside compiled programs, add Hopper (its free demo mode works with REA) or Ghidra: rea.tools/get-started/#native. You can ask your agent to set it up.";

/** A first request that works for any app; brackets mark what to fill in. */
export const SETUP_EXAMPLE_REQUEST =
  "Use REA to find out how [a feature] works in [an app on this computer].";

const displayNames: ReadonlyMap<string, string> = new Map(
  SUPPORTED_CLIENT_DEFINITIONS.map(({ name, displayName }) => [
    name,
    displayName,
  ]),
);

export const clientDisplayName = (id: string): string =>
  displayNames.get(id) ?? id;

export const humanList = (
  values: readonly string[],
  type: "conjunction" | "disjunction" = "conjunction",
): string => new Intl.ListFormat("en", { type }).format(values);

/** Clients setup changed in this run; they must restart to load REA. */
export const changedSetupClients = (
  clients: Readonly<Record<string, ClientConfigurationResult>>,
): readonly string[] =>
  Object.entries(clients)
    .filter(([, client]) => client.status === "configured")
    .map(([id]) => id);

/** Clients whose REA registration is in place after setup. */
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

export const setupNextStep = (
  clients: Readonly<Record<string, ClientConfigurationResult>>,
  doctor: SetupDoctorSummary,
  platform: NodeJS.Platform,
): SetupNextStep => {
  const step = clientNextStep(clients, doctor);
  return doctor.availableProviders.some((id) =>
    NATIVE_ANALYSIS_PROVIDER_IDS.has(id),
  )
    ? step
    : { ...step, addAnalysisTool: addAnalysisToolMessage(platform) };
};

const clientNextStep = (
  clients: Readonly<Record<string, ClientConfigurationResult>>,
  doctor: SetupDoctorSummary,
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
    message:
      "No AI agent can use REA yet. Run REA setup again and choose an agent.",
  };
};
