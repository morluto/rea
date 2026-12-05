import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  cancel,
  confirm,
  intro,
  isCancel,
  multiselect,
  outro,
} from "@clack/prompts";

import type {
  SetupAction,
  SetupConfirmationDecision,
  SetupConfirmationContext,
  SetupClientState,
  SetupHopperInstallUnavailable,
  SetupProgressEvent,
  SetupResult,
} from "../application/SetupTypes.js";
import {
  clientDisplayName,
  humanList,
  readySetupClients,
  type SetupNextStep,
} from "../application/SetupNextStep.js";
import { invokingPackageRunner } from "../application/ClientRegistrationIdentity.js";

const promptStreams = {
  input: process.stdin,
  output: process.stderr,
  withGuide: true,
} as const;

/** One setup invocation's terminal rail: it opens exactly once. */
export interface SetupJourney {
  introduced: boolean;
}

export const createSetupJourney = (): SetupJourney => ({ introduced: false });

/** Select agent targets, then review the resolved plan before consent. */
export const confirmInteractiveSetup = async (
  actions: readonly SetupAction[],
  accessible: boolean,
  context?: SetupConfirmationContext,
  signal?: AbortSignal,
  journey: SetupJourney = createSetupJourney(),
): Promise<SetupConfirmationDecision> => {
  // A scoped run skips selection and starts at confirmation; either stage
  // opens the rail when it is the first to render.
  if (!journey.introduced) {
    journey.introduced = true;
    intro("REA setup", promptStreams);
    writeLine(
      "│  Understand local apps and binaries from your terminal or agent.",
    );
    renderDetectedSummary(context?.clientStates ?? []);
    renderKeyboardHelp(accessible);
  }
  if (context?.stage === "select") {
    const selected = await selectSetupActions(
      actions,
      accessible,
      context,
      signal,
    );
    return selected === undefined
      ? cancelledDecision()
      : { approved: false, selectedActionIds: selected };
  }
  if (actions.length === 0) return { approved: true, selectedActionIds: [] };
  renderPreflight(actions);
  if (context?.remediation !== undefined) {
    writeLine("│");
    writeLine(`│  ${context.remediation}`);
  }
  const approved = await confirm({
    ...promptStreams,
    ...(signal === undefined ? {} : { signal }),
    message:
      actions.length === 1
        ? "Apply this change?"
        : `Apply these ${String(actions.length)} changes?`,
    initialValue: true,
    active: "Yes, apply",
    inactive: "No, cancel",
    vertical: accessible,
  });
  if (isCancel(approved) || !approved) return cancelledDecision();
  return { approved: true, selectedActionIds: actions.map(({ id }) => id) };
};

/** Render stable, append-only progress for real setup operations. */
export const renderSetupProgress = (event: SetupProgressEvent): void => {
  const [symbol, status] =
    event.state === "started"
      ? ["◇", "working…"]
      : event.state === "completed"
        ? ["◆", "done"]
        : event.state === "warning"
          ? ["!", "needs attention"]
          : ["✗", "failed"];
  const suffix = event.detail === undefined ? "" : ` · ${event.detail}`;
  writeLine(`${symbol}  ${event.label}: ${status}${suffix}`);
};

/**
 * Show a resolved plan that was not applied to a human at a terminal: a dry
 * run, or a plan that still needs approval the terminal could not prompt for.
 */
export const renderSetupPlan = (
  actions: readonly SetupAction[],
  remediation: string | undefined,
  closing: string,
  hopper?: SetupHopperInstallUnavailable,
): void => {
  intro("REA setup plan", promptStreams);
  renderPreflight(actions);
  // Hopper's host diagnosis and any other manual step are both part of the plan.
  if (hopper !== undefined) {
    writeLine("│");
    for (const line of hopperInstallUnavailableLines(hopper))
      writeLine(`│  ${line}`);
  }
  if (remediation !== undefined && remediation !== hopper?.remediation) {
    writeLine("│");
    writeLine(`│  ${remediation}`);
  }
  outro(closing, promptStreams);
};

/** Finish an interactive setup journey without exposing the full doctor catalog. */
export const renderInteractiveSetupResult = (
  result: SetupResult,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  journey?: SetupJourney,
): void => {
  if (result.status === "planned" || result.status === "cancelled") return;
  if (journey !== undefined && !journey.introduced) {
    journey.introduced = true;
    intro("REA setup", promptStreams);
  }
  renderHopperInstallUnavailable(result);
  if (result.status === "ready") {
    const { nextStep } = result;
    renderReadyCapabilities(result, nextStep);
    if (nextStep !== undefined)
      outro(readyNextStep(nextStep, environment), promptStreams);
    return;
  }
  writeLine(`!  ${result.remediation ?? "Setup needs attention."}`);
  for (const resource of result.cleanup?.resources ?? [])
    writeLine(`   Pending cleanup: ${resource}`);
  outro(
    `Run \`${cliInvocation(environment)} doctor\` for the remaining checks.`,
    promptStreams,
  );
};

const hopperInstallUnavailableLines = (
  unavailable: SetupHopperInstallUnavailable,
): readonly [string, string] => {
  const { architecture, distribution, remediation } = unavailable;
  const host =
    distribution === null
      ? "an unidentified Linux distribution"
      : JSON.stringify(
          [distribution.id, distribution.version].filter(Boolean).join(" "),
        );
  return [
    `Automatic Hopper installation is unavailable on ${host} (${architecture}).`,
    remediation,
  ];
};

const renderHopperInstallUnavailable = (result: SetupResult): void => {
  const unavailable = result.hopperInstallUnavailable;
  if (unavailable === undefined) return;
  const [diagnosis, remediation] = hopperInstallUnavailableLines(unavailable);
  writeLine(`!  ${diagnosis}`);
  if (result.remediation?.includes(remediation) !== true)
    writeLine(`   ${remediation}`);
};

const selectSetupActions = async (
  actions: readonly SetupAction[],
  accessible: boolean,
  context: SetupConfirmationContext,
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> => {
  const clientStates = context.clientStates.filter(
    ({ client }) => client.format !== "unsupported",
  );
  const initial = new Set(context.selectedClientIds);
  let selectedClientIds: readonly string[] | undefined;
  for (;;) {
    selectedClientIds = accessible
      ? await selectClientsAccessibly(clientStates, initial, signal)
      : await selectClients(clientStates, initial, signal);
    if (selectedClientIds === undefined) return undefined;
    if (selectedClientIds.length > 0 || clientStates.length === 0) break;
    // An empty choice is valid, but it leaves every agent without REA.
    const proceed = await confirm({
      ...promptStreams,
      ...(signal === undefined ? {} : { signal }),
      message:
        "No agent selected, so your AI agent won't be able to use REA. Continue anyway?",
      initialValue: false,
      active: "Yes, continue",
      inactive: "No, choose an agent",
      vertical: accessible,
    });
    if (isCancel(proceed)) return undefined;
    if (proceed) break;
  }
  const selectedActionIds = selectedClientIds.map(
    (id) => `configure_client:${id}`,
  );
  const skill = actions.find(({ kind }) => kind === "install_skill");
  if (skill !== undefined) {
    if (selectedClientIds.length > 0) selectedActionIds.push(skill.id);
    else {
      const included = await confirm({
        ...promptStreams,
        ...(signal === undefined ? {} : { signal }),
        message:
          "Add REA's guide for AI agents that run REA from the terminal?",
        initialValue: false,
        vertical: accessible,
      });
      if (isCancel(included)) return undefined;
      if (included) selectedActionIds.push(skill.id);
    }
  }
  const hopper = actions.find(({ kind }) => kind === "install_hopper");
  if (hopper !== undefined) {
    const included = await confirm({
      ...promptStreams,
      ...(signal === undefined ? {} : { signal }),
      message: "Install Hopper for deep binary analysis?",
      initialValue: false,
      vertical: accessible,
    });
    if (isCancel(included)) return undefined;
    if (included) selectedActionIds.push(hopper.id);
  }
  return selectedActionIds;
};

const clientHint = (state: SetupClientState): string =>
  state.configured
    ? "REA already configured · selected from existing configuration"
    : state.client.configPathError !== undefined
      ? state.client.configPathError
      : state.status === "invalid"
        ? "Existing configuration needs repair before setup"
        : state.status === "foreign"
          ? "Another program uses the name rea here · rename or remove it first"
          : state.detected
            ? "Detected on this computer"
            : "Not detected · configuration is still available";

const selectClients = async (
  states: readonly SetupClientState[],
  initial: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> => {
  if (states.length === 0) return [];
  const selection = await multiselect({
    ...promptStreams,
    ...(signal === undefined ? {} : { signal }),
    message: "Which agents should use REA?",
    options: states.map((state) => ({
      value: state.client.name,
      label: clientDisplayName(state.client.name),
      hint: clientHint(state),
    })),
    initialValues: states
      .filter(({ client }) => initial.has(client.name))
      .map(({ client }) => client.name),
    required: false,
    maxItems: Math.max(
      3,
      Math.min(states.length, (process.stderr.rows ?? 24) - 8),
    ),
    showInstructions: true,
  });
  return isCancel(selection) ? undefined : selection;
};

const selectClientsAccessibly = async (
  states: readonly SetupClientState[],
  initial: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> => {
  const selected: string[] = [];
  for (const state of states) {
    const included = await confirm({
      ...promptStreams,
      ...(signal === undefined ? {} : { signal }),
      message: `Configure ${clientDisplayName(state.client.name)}? ${clientHint(state)}`,
      initialValue: initial.has(state.client.name),
      vertical: true,
    });
    if (isCancel(included)) return undefined;
    if (included) selected.push(state.client.name);
  }
  return selected;
};

const renderDetectedSummary = (states: readonly SetupClientState[]): void => {
  const detected = states.filter(({ detected }) => detected);
  writeLine("│");
  writeLine(
    detected.length === 0
      ? "◆  No agents detected. Choose any supported agent below."
      : `◆  Detected: ${humanList(detected.map(({ client }) => clientDisplayName(client.name)))}`,
  );
};

const renderKeyboardHelp = (accessible: boolean): void => {
  writeLine("│");
  writeLine(
    accessible
      ? "│  Keys: Enter answer · Ctrl-C cancel"
      : "│  Keys: ↑/↓ navigate · Space toggle · Enter confirm · Ctrl-C cancel",
  );
};

const cliInvocation = (environment: Readonly<NodeJS.ProcessEnv>): string => {
  const runner = invokingPackageRunner(environment, HOST_PLATFORM.platform);
  return runner === undefined ? "rea" : `${runner} rea-agents`;
};

const renderReadyCapabilities = (
  result: SetupResult,
  nextStep: SetupNextStep | undefined,
): void => {
  writeLine("◆  What you can do now");
  const readyClients = readySetupClients(result.clients, result.doctor);
  writeLine(
    readyClients.length > 0
      ? `│  Agents that can use REA: ${humanList(readyClients.map(clientDisplayName))}`
      : "│  No AI agent is connected to REA yet.",
  );
  const providers = readyProviders(result);
  if (providers.length > 0)
    writeLine(`│  Deep analysis: ${humanList(providers)}`);
  if (nextStep?.exampleRequest !== undefined) {
    writeLine("│");
    writeLine("│  Ask your agent something like:");
    writeLine(`│  "${nextStep.exampleRequest}"`);
  }
};

/** The terminal's wording of the next step; its picker needs Space. */
const readyNextStep = (
  nextStep: SetupNextStep,
  environment: Readonly<NodeJS.ProcessEnv>,
): string =>
  nextStep.action === "connect_client"
    ? `Next: to use REA from your AI agent, run \`${cliInvocation(environment)} setup\` again, make sure your agent is selected, then press Enter.`
    : `Next: ${nextStep.message}`;

const readyProviders = (result: SetupResult): readonly string[] =>
  result.doctor.availableProviders.map(displayProviderId);

/** Product spellings that title case would distort. Lookup ids stay lowercase. */
const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ida: "IDA",
  jadx: "JADX",
};

const displayProviderId = (id: string): string =>
  PROVIDER_DISPLAY_NAMES[id] ??
  (id.length === 0 ? id : `${id[0]?.toUpperCase() ?? ""}${id.slice(1)}`);

const renderPreflight = (actions: readonly SetupAction[]): void => {
  writeLine("│");
  writeLine("◆  Ready to review");
  for (const action of actions) {
    writeLine("│");
    writeLine(`│  ${action.operation.toUpperCase()}  ${action.label}`);
    writeLine(`│          ${action.target}`);
    if (action.backupPath !== undefined)
      writeLine(`│          backup: ${action.backupPath}`);
    for (const origin of action.networkOrigins ?? [])
      writeLine(`│          network: ${origin}`);
    if (action.integrity !== undefined)
      writeLine(`│          integrity: ${action.integrity}`);
    for (const command of action.commands ?? [])
      writeLine(`│          command: ${command}`);
    writeLine(`│          ${action.detail}`);
    if (action.external) writeLine("│          external software");
  }
  writeLine("│");
  writeLine(
    "│  REA will preserve unrelated configuration and will not install or upgrade Node.js, npm, Homebrew, Java, or Ghidra.",
  );
};

const cancelledDecision = (): SetupConfirmationDecision => {
  cancel("Setup cancelled. No changes were made.", promptStreams);
  return {
    approved: false,
    selectedActionIds: [],
    cancelled: true,
  };
};

const writeLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};
