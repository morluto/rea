import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  cancel,
  confirm,
  intro,
  isCancel,
  multiselect,
  select,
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
  MCP_TOOL_PACKS,
  type McpToolPackId,
} from "../contracts/mcpToolPacks.js";
import { clientDisplayName } from "../application/SupportedClients.js";
import {
  humanList,
  readySetupClients,
  type SetupNextStep,
} from "../application/SetupNextStep.js";
import { cliInvocation } from "../application/ClientRegistrationIdentity.js";
import { providerDisplayName } from "./providerDisplayName.js";

const promptStreams = {
  input: process.stdin,
  output: process.stderr,
  withGuide: true,
} as const;

export const chooseInteractiveToolPack = async (
  accessible: boolean,
  signal?: AbortSignal,
): Promise<McpToolPackId | "keep" | "cancel"> => {
  const streams = {
    ...promptStreams,
    ...(signal === undefined ? {} : { signal }),
  };
  const options = [
    {
      value: "keep" as const,
      label: "Keep my settings (all tools for a new setup)",
    },
    ...MCP_TOOL_PACKS.map(({ id, label }) => ({ value: id, label })),
  ];
  const message =
    "Which tools should your agent see? A smaller set leaves more room for your conversation.";
  if (accessible) {
    writeLine(message);
    for (const option of options) {
      const chosen = await confirm({
        ...streams,
        message: option.label + "?",
        vertical: true,
        initialValue: option.value === "keep",
      });
      if (isCancel(chosen)) return "cancel";
      if (chosen) return option.value;
    }
    return "keep";
  }
  const choice = await select<McpToolPackId | "keep">({
    ...streams,
    message,
    options,
    initialValue: "keep",
  });
  return isCancel(choice) ? "cancel" : choice;
};

export interface SetupJourney {
  introduced: boolean;
}

export const createSetupJourney = (): SetupJourney => ({ introduced: false });

export const confirmInteractiveSetup = async (
  actions: readonly SetupAction[],
  accessible: boolean,
  context?: SetupConfirmationContext,
  signal?: AbortSignal,
  journey: SetupJourney = createSetupJourney(),
): Promise<SetupConfirmationDecision> => {
  if (!journey.introduced) {
    journey.introduced = true;
    intro("REA setup", promptStreams);
    writeLine(
      "│  REA can inspect files on its own. For deeper analysis of compiled programs, it uses a separate tool such as Ghidra.",
    );
    renderNotice(context?.notice);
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

const additionalHopperRemediation = (
  remediation: string | undefined,
  hopperRemediation: string | undefined,
): string | undefined =>
  hopperRemediation !== undefined &&
  remediation?.includes(hopperRemediation) !== true
    ? hopperRemediation
    : undefined;

export const renderSetupPlan = (
  {
    plannedActions: actions,
    remediation,
    notice,
  }: Pick<SetupResult, "plannedActions" | "remediation" | "notice">,
  closing: string,
  hopperRemediation?: string,
): void => {
  intro("REA setup plan", promptStreams);
  renderNotice(notice);
  if (actions.length > 0) renderPreflight(actions);
  const additionalRemediation = additionalHopperRemediation(
    remediation,
    hopperRemediation,
  );
  if (additionalRemediation !== undefined) {
    writeLine("│");
    writeLine("│  " + additionalRemediation);
  }
  const note =
    remediation ??
    (actions.length === 0 ? "Nothing needs to change." : undefined);
  if (note !== undefined) {
    writeLine("│");
    writeLine(`│  ${note}`);
  }
  outro(closing, promptStreams);
};

export const renderInteractiveSetupResult = (
  result: SetupResult,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  journey?: SetupJourney,
): void => {
  if (result.status === "planned" || result.status === "cancelled") return;
  if (journey !== undefined && !journey.introduced) {
    journey.introduced = true;
    intro("REA setup", promptStreams);
    renderNotice(result.notice);
  }
  const hopperRemediation = additionalHopperRemediation(
    result.remediation,
    result.hopperInstallUnavailable?.remediation,
  );
  if (hopperRemediation !== undefined) writeLine("!  " + hopperRemediation);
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
    `Run \`${cliInvocation(environment, HOST_PLATFORM.platform)} doctor\` for the remaining checks.`,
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
  const found = states.filter(
    ({ client, detected, configured }) =>
      detected || configured || initial.has(client.name),
  );
  const others = states.filter((state) => !found.includes(state));
  const selected = await confirmClients(found, initial, signal);
  if (selected === undefined || others.length === 0) return selected;
  const showOthers = await confirm({
    ...promptStreams,
    ...(signal === undefined ? {} : { signal }),
    message:
      "Set up an agent that was not found on this computer? If you choose Yes, setup asks about each one.",
    initialValue: found.length === 0,
    vertical: true,
  });
  if (isCancel(showOthers)) return undefined;
  if (!showOthers) return selected;
  const added = await confirmClients(others, initial, signal);
  return added === undefined ? undefined : [...selected, ...added];
};

const confirmClients = async (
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

const renderNotice = (notice: string | undefined): void => {
  if (notice === undefined) return;
  writeLine("│");
  writeLine(`!  ${notice}`);
};

const renderDetectedSummary = (states: readonly SetupClientState[]): void => {
  const detected = states.filter(({ detected }) => detected);
  writeLine("│");
  writeLine(
    detected.length === 0
      ? "◆  No agents detected. Choose any supported agent below."
      : `◆  Detected: ${humanList(detected.map(({ client }) => clientDisplayName(client.name)))}`,
  );
  renderClientsNeedingAttention(states, []);
};

const renderClientsNeedingAttention = (
  states: readonly SetupClientState[],
  readyClients: readonly string[],
): boolean => {
  let needed = false;
  for (const { client, remediation } of states) {
    if (remediation === undefined || readyClients.includes(client.name))
      continue;
    needed = true;
    writeLine("│");
    writeLine(
      `!  ${clientDisplayName(client.name)} can't use REA yet: ${remediation.trim().replaceAll("\n", "\n   ")}`,
    );
  }
  return needed;
};

const renderKeyboardHelp = (accessible: boolean): void => {
  writeLine("│");
  writeLine(
    accessible
      ? "│  Keys: Enter answer · Ctrl-C cancel"
      : "│  Keys: ↑/↓ navigate · Space toggle · Enter confirm · Ctrl-C cancel",
  );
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
  if (renderClientsNeedingAttention(result.clientStates, readyClients))
    writeLine(
      "│  After fixing that, run setup again. You can ask your agent to help.",
    );
  const providers = readyProviders(result);
  if (providers.length > 0)
    writeLine(`│  Deep analysis: ${humanList(providers)}`);
  if (nextStep?.exampleRequest !== undefined) {
    writeLine("│");
    writeLine("│  Ask your agent something like:");
    writeLine(`│  "${nextStep.exampleRequest}"`);
  }
  if (nextStep?.addAnalysisTool !== undefined) {
    writeLine("│");
    writeLine(`│  ${nextStep.addAnalysisTool}`);
  }
};

const readyNextStep = (
  nextStep: SetupNextStep,
  environment: Readonly<NodeJS.ProcessEnv>,
): string =>
  nextStep.action === "connect_client"
    ? `Next: to use REA from your AI agent, run \`${cliInvocation(environment, HOST_PLATFORM.platform)} setup\` again, make sure your agent is selected, then press Enter.`
    : `Next: ${nextStep.message}`;

const readyProviders = (result: SetupResult): readonly string[] =>
  result.doctor.availableProviders.map(providerDisplayName);

const renderPreflight = (actions: readonly SetupAction[]): void => {
  writeLine("│");
  writeLine("◆  Setup will make these changes");
  for (const action of actions) {
    writeLine("│");
    writeLine(`│  ${reviewTitle(action)}`);
    if (action.prerequisite !== undefined)
      writeLine(`│     Before you approve: ${action.prerequisite}`);
    writeLine(`│     ${reviewTarget(action)}`);
    if (action.toolFamilies !== undefined) {
      const pack = MCP_TOOL_PACKS.find(
        ({ families }) => families.join(",") === action.toolFamilies,
      );
      writeLine(`│     Tool selection — ${pack?.label ?? action.toolFamilies}`);
    }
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
