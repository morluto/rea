import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  cancel,
  confirm,
  intro,
  isCancel,
  multiselect,
  outro,
} from "@clack/prompts";

import {
  SYSTEM_PACKAGE_MANAGER_TARGET,
  type SetupAction,
  type SetupConfirmationDecision,
  type SetupConfirmationContext,
  type SetupClientState,
  type SetupProgressEvent,
  type SetupResult,
} from "../application/SetupTypes.js";
import {
  clientDisplayName,
  humanList,
  readySetupClients,
  type SetupNextStep,
} from "../application/SetupNextStep.js";
import { invokingPackageRunner } from "../application/ClientRegistrationIdentity.js";
import { cliCommandFor } from "../contracts/cliCommandNames.js";
import { BINARY_ANALYSIS_PROVIDER_IDS } from "../application/binary/BinaryProviderIds.js";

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
): void => {
  intro("REA setup plan", promptStreams);
  renderPreflight(actions);
  // A known manual step belongs to the plan, as it does at approval.
  if (remediation !== undefined) {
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
  if (result.status === "ready") {
    const { nextStep } = result;
    renderReadyCapabilities(result, nextStep, environment);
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
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  const readyClients = readySetupClients(result.clients, result.doctor);
  for (const line of describeReadyCapabilities(
    result,
    readyClients,
    cliInvocation(environment),
    nextStep,
  ))
    writeLine(line);
};

/** Ready capabilities, configured JEB diagnostics, and next-step guidance. */
export const describeReadyCapabilities = (
  result: SetupResult,
  readyClients: readonly string[],
  cli: string,
  nextStep: SetupNextStep | undefined = undefined,
): readonly string[] => {
  const providers = readyProviders(result);
  const binaryReady = result.doctor.availableProviders.some((id) =>
    BINARY_ANALYSIS_PROVIDER_IDS.has(id),
  );
  const jebConfigured = result.doctor.providerInspections?.some(
    ({ id, configured }) => id === "jeb" && configured,
  );
  const jebClient = result.doctor.scope.clients[0];
  return [
    "◆  What you can do now",
    ...(readyClients.length > 0
      ? [
          `│  Agents that can use REA: ${humanList(readyClients.map(clientDisplayName))}`,
        ]
      : ["│  No AI agent is connected to REA yet."]),
    ...(providers.length > 0
      ? [`│  Deep analysis: ${humanList(providers)}`]
      : []),
    ...(result.doctor.identity?.skill.state === "aligned"
      ? ["│  Guided reverse-engineering workflows: installed"]
      : []),
    `│  CLI: ${cli} ${binaryReady ? "analyze /path/to/app" : "capabilities"}`,
    ...(jebConfigured
      ? [
          jebClient === undefined
            ? `│  JEB diagnostics: ${cli} ${cliCommandFor("inspect_jeb_client")} (using this terminal's JEB settings)`
            : `│  JEB diagnostics: in ${jebClient}, include jeb in the current tool-family selection and restart after any scope change. Then call MCP inspect_jeb_client using that client's saved JEB settings.`,
        ]
      : []),
    ...(readyClients[0] === undefined
      ? []
      : [
          `│  Try in ${readyClients[0]}: "Explain how a feature works in /path/to/app and show the evidence."`,
        ]),
    ...(nextStep?.exampleRequest !== undefined
      ? [
          "│",
          "│  Ask your agent something like:",
          `│  "${nextStep.exampleRequest}"`,
        ]
      : []),
    ...(nextStep?.addAnalysisTool !== undefined
      ? ["│", `│  ${nextStep.addAnalysisTool}`]
      : []),
  ];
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

/**
 * The review a person approves: what changes, where, and what is downloaded
 * or run. Each action's full detail and integrity stay in the JSON plan.
 */
const renderPreflight = (actions: readonly SetupAction[]): void => {
  writeLine("│");
  writeLine("◆  Setup will make these changes");
  for (const action of actions) {
    writeLine("│");
    writeLine(`│  ${reviewTitle(action)}`);
    if (action.prerequisite !== undefined)
      writeLine(`│     Before you approve: ${action.prerequisite}`);
    writeLine(`│     ${reviewTarget(action)}`);
    for (const origin of action.networkOrigins ?? [])
      writeLine(`│     Downloads from: ${origin}`);
    for (const command of action.commands ?? [])
      writeLine(`│     Runs: ${command}`);
  }
  writeLine("│");
  writeLine(
    "│  Your other settings stay as they are. Setup won't install or update Node.js, npm, Homebrew, Java, or Ghidra.",
  );
};

const reviewTitle = (action: SetupAction): string => {
  switch (action.kind) {
    case "configure_client":
      return `Connect REA to ${action.label}`;
    case "install_skill":
      return action.id === "install_skill:claude_code"
        ? "Add REA's guide for Claude Code"
        : "Add REA's guide for your AI agents";
    case "install_hopper":
      return "Install Hopper, a tool for analyzing compiled programs";
    case "install_agentenv":
      return `Install ${action.label}`;
    case "pack_build_runtime":
      return "Create REA's build-computer archive";
  }
};

const reviewTarget = (action: SetupAction): string => {
  if (action.backupPath !== undefined)
    return `Changes ${action.target} (a backup is kept at ${action.backupPath})`;
  if (action.target === SYSTEM_PACKAGE_MANAGER_TARGET)
    return "Uses your system's package manager";
  // An install can replace an existing copy, such as a changed REA guide.
  switch (action.operation) {
    case "create":
      return `Adds ${action.target}`;
    case "update":
      return `Changes ${action.target}`;
    case "install":
      return `Adds or updates ${action.target}`;
  }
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
