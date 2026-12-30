import type { DoctorReport } from "../application/Doctor.js";
import {
  addAnalysisToolMessage,
  humanList,
  SETUP_EXAMPLE_REQUEST,
  type SetupAnalysisTools,
} from "../application/SetupNextStep.js";
import { doctorScopeArguments } from "../application/DoctorScope.js";
import { doctorShellArgument } from "../application/DoctorShellArgument.js";
import { clientDisplayName } from "../application/SupportedClients.js";
import { isDesktopBuildCheck } from "../domain/doctorProviderIds.js";
import { ASK_BEFORE_INSTALLING } from "../domain/toolSetupRemediation.js";
import type { DoctorCheck } from "../ports/DoctorProviderInspection.js";
import { isRecord } from "../kernel/isRecord.js";
import { providerDisplayName } from "./providerDisplayName.js";

type Repair = "steps" | "agent";

interface Problem {
  readonly text: string;
  readonly repair: Repair;
}

interface DoctorSummaryContext {
  readonly invocation: string;
  readonly tools: SetupAnalysisTools;
}

const REGISTRATION_CHECK = "registration:";
const SKILL_CHECK = "skill:identity";

const checkProvider = (
  { name }: DoctorCheck,
  report: DoctorReport,
): string | undefined => {
  const owns = (id: string): boolean =>
    name === id || name.startsWith(`${id}-`) || name === `provider:${id}`;
  return owns("hopper")
    ? "hopper"
    : (report.providerInspections?.find(({ id }) => owns(id))?.id ??
        report.scope.providers.find(owns));
};

const failingChecks = (report: DoctorReport): readonly DoctorCheck[] => {
  if (report.scope_checks !== undefined)
    return report.scope_checks.filter(({ ok }) => !ok);
  const configured = report.configured_scope?.failing_checks;
  const reported = new Set(configured?.map(({ name }) => name));
  return [
    ...report.checks.filter(
      (check) =>
        !check.ok &&
        !reported.has(check.name) &&
        check.name !== SKILL_CHECK &&
        !check.name.startsWith(REGISTRATION_CHECK) &&
        !isDesktopBuildCheck(check.name) &&
        checkProvider(check, report) === undefined,
    ),
    ...(configured === undefined ? [] : configured),
  ];
};

const isProcessObservationCheck = ({ details }: DoctorCheck): boolean =>
  isRecord(details) && details["process_observation_failure"] !== undefined;

const checkText = (check: DoctorCheck): string => {
  if (isProcessObservationCheck(check))
    return "This computer blocked REA from checking running programs, so Java couldn't be tested.";
  const { name, detail, remediation } = check;
  return (
    [detail, remediation?.replace(`${ASK_BEFORE_INSTALLING} `, "")]
      .filter((text) => text !== undefined && text !== "")
      .map((text) => (/[.!?]$/u.test(text!) ? text : `${text}.`))
      .join(" ") || `${name} needs attention.`
  );
};

const registrationProblem = (
  check: DoctorCheck,
  report: DoctorReport,
): Problem => {
  const client = check.name.slice(REGISTRATION_CHECK.length);
  const state = report.identity?.registrations.find(
    (registration) => registration.client === client,
  )?.state;
  const problem =
    state === undefined || state === "missing"
      ? "is not connected to REA"
      : "can't use REA yet";
  return {
    text: `${clientDisplayName(client)} ${problem}. ${check.remediation ?? ""}`,
    repair: "steps",
  };
};

const problemFor = (
  check: DoctorCheck,
  report: DoctorReport,
  doctorCommand: string,
): Problem => {
  if (check.name.startsWith(REGISTRATION_CHECK))
    return registrationProblem(check, report);
  if (check.name === "host")
    return check.classification === "unsupported_host"
      ? {
          text: `This computer isn't supported. On a supported computer, run \`${doctorCommand}\`.`,
          repair: "steps",
        }
      : {
          text: "REA couldn't check whether this computer is supported.",
          repair: "agent",
        };
  if (check.name === SKILL_CHECK)
    return {
      text: `REA's guide for AI agents needs attention. ${check.remediation ?? check.detail ?? ""}`,
      repair: "steps",
    };
  const provider = checkProvider(check, report);
  return {
    text:
      provider === undefined
        ? checkText(check)
        : `${providerDisplayName(provider)} isn't ready: ${checkText(check)}`,
    repair: "agent",
  };
};

const reportedProblems = (
  report: DoctorReport,
  doctorCommand: string,
): readonly Problem[] => {
  const providers = new Set<string>();
  return failingChecks(report).flatMap((check) => {
    const provider = checkProvider(check, report);
    if (provider !== undefined) {
      if (providers.has(provider)) return [];
      providers.add(provider);
    }
    return [problemFor(check, report, doctorCommand)];
  });
};

type AgentAccess =
  | { readonly state: "connected"; readonly clients: readonly string[] }
  | { readonly state: "missing" | "unchecked" };

const agentAccess = ({ identity, scope }: DoctorReport): AgentAccess => {
  if (identity === undefined) return { state: "unchecked" };
  const clients = new Set<string>();
  for (const { client, state } of identity.registrations) {
    if (
      state === "aligned" &&
      (scope.clients.length === 0 || scope.clients.includes(client))
    )
      clients.add(client);
  }
  if (clients.size > 0) return { state: "connected", clients: [...clients] };
  return { state: scope.mode === "audit-wide" ? "missing" : "unchecked" };
};

const nextStep = (
  problems: readonly Problem[],
  agents: AgentAccess,
  invocation: string,
  detailsCommand: string,
): string => {
  const repairs = new Set(problems.map(({ repair }) => repair));
  if (repairs.has("steps"))
    return "Next: follow the steps above. You can ask your agent to help.";
  if (repairs.has("agent"))
    return `Next: ask your agent to fix this with the details from \`${detailsCommand}\`.`;
  if (agents.state === "missing")
    return `Next: run \`${invocation} setup\` to connect your AI agent to REA.`;
  return agents.state === "connected"
    ? `Next: ask your agent something like "${SETUP_EXAMPLE_REQUEST}"`
    : "Everything you asked about is ready.";
};

export const doctorSummary = (
  report: DoctorReport,
  { invocation, tools }: DoctorSummaryContext,
): string => {
  const { scope, availableProviders, identity } = report;
  const auditWide = scope.mode === "audit-wide";
  const doctorCommand = [
    `${invocation} doctor`,
    ...doctorScopeArguments(scope).map((argument) =>
      doctorShellArgument(argument, tools.platform),
    ),
  ].join(" ");
  const detailsCommand = `${doctorCommand} --json`;
  const agents = agentAccess(report);
  const problems = reportedProblems(report, doctorCommand);
  const hostFailed = report.checks.some(
    ({ name, ok }) => name === "host" && !ok,
  );
  const lines = ["REA check", ""];
  if (
    report.checks.some(({ name, ok }) => name === "node" && ok) &&
    !hostFailed
  )
    lines.push("✓  REA runs on this computer.");
  if (!hostFailed && agents.state === "connected")
    lines.push(
      `✓  Agents that can use REA: ${humanList(agents.clients.map(clientDisplayName))}.`,
    );
  else if (!hostFailed && agents.state === "missing")
    lines.push("!  No AI agent can use REA yet.");
  if (scope.skill && identity?.skill.state === "aligned")
    lines.push("✓  REA's guide for AI agents is up to date.");
  if (
    scope.target !== null &&
    report.checks.some(({ name, ok }) => name === "target" && ok)
  )
    lines.push(`✓  REA can read ${scope.target}.`);
  if (availableProviders.length > 0)
    lines.push(
      `✓  Tools for looking inside compiled programs: ${humanList(availableProviders.map(providerDisplayName))}.`,
    );
  for (const { text } of problems)
    lines.push(`!  ${text.trim().replaceAll("\n", "\n   ")}`);
  if (
    auditWide &&
    !hostFailed &&
    availableProviders.length === 0 &&
    (report.configured_scope === undefined ||
      report.configured_scope.providers.length === 0)
  )
    lines.push(`-  Optional: ${addAnalysisToolMessage(tools)}`);
  lines.push(
    "",
    nextStep(problems, agents, invocation, detailsCommand),
    `All details: \`${detailsCommand}\``,
  );
  return `${lines.join("\n")}\n`;
};
