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
import { providerDisplayName } from "./providerDisplayName.js";

type Repair = "settings" | "setup" | "agent";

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
        check.name !== "host" &&
        check.name !== SKILL_CHECK &&
        !check.name.startsWith(REGISTRATION_CHECK) &&
        !isDesktopBuildCheck(check.name) &&
        checkProvider(check, report) === undefined,
    ),
    ...(configured === undefined ? [] : configured),
  ];
};

const checkText = ({ name, detail, remediation }: DoctorCheck): string =>
  [detail, remediation?.replace(`${ASK_BEFORE_INSTALLING} `, "")]
    .filter((text) => text !== undefined && text !== "")
    .map((text) => (/[.!?]$/u.test(text!) ? text : `${text}.`))
    .join(" ") || `${name} needs attention.`;

const registrationProblem = (
  check: DoctorCheck,
  report: DoctorReport,
): Problem => {
  const client = check.name.slice(REGISTRATION_CHECK.length);
  const name = clientDisplayName(client);
  const state = report.identity?.registrations.find(
    (registration) => registration.client === client,
  )?.state;
  switch (state) {
    case undefined:
      return {
        text: `${name} is not connected to REA: ${check.remediation ?? "it was not found on this computer."}`,
        repair: "agent",
      };
    case "missing":
      return { text: `${name} is not connected to REA yet.`, repair: "setup" };
    case "stale":
      return {
        text: `${name} can't use REA: its REA settings are out of date.`,
        repair: "setup",
      };
    default:
      return {
        text: `${name} can't use REA yet: ${check.remediation ?? "its settings could not be read."}`,
        repair: state === "manual" ? "agent" : "settings",
      };
  }
};

const problemFor = (check: DoctorCheck, report: DoctorReport): Problem => {
  if (check.name.startsWith(REGISTRATION_CHECK))
    return registrationProblem(check, report);
  if (check.name === SKILL_CHECK) {
    const state = report.identity?.skill.state;
    if (state === "missing" || state === "stale")
      return {
        text: `REA's guide for AI agents is ${state === "missing" ? "missing" : "out of date"}.`,
        repair: "setup",
      };
    return {
      text: `REA's guide for AI agents needs attention: ${checkText(check)}`,
      repair: "agent",
    };
  }
  const provider = checkProvider(check, report);
  return {
    text:
      provider === undefined
        ? checkText(check)
        : `${providerDisplayName(provider)} isn't ready: ${checkText(check)}`,
    repair: "agent",
  };
};

const reportedProblems = (report: DoctorReport): readonly Problem[] => {
  const providers = new Set<string>();
  return failingChecks(report).flatMap((check) => {
    const provider = checkProvider(check, report);
    if (provider !== undefined) {
      if (providers.has(provider)) return [];
      providers.add(provider);
    }
    return [problemFor(check, report)];
  });
};

const nextStep = (
  problems: readonly Problem[],
  connected: boolean,
  needsAgent: boolean,
  invocation: string,
  detailsCommand: string,
): string => {
  const repairs = new Set(problems.map(({ repair }) => repair));
  if (repairs.has("settings"))
    return `Next: fix the settings named above, then run \`${invocation} setup\`. You can ask your agent to help.`;
  if (repairs.has("setup"))
    return `Next: run \`${invocation} setup\` to repair this, then restart your agent. You can ask your agent to help.`;
  if (repairs.has("agent"))
    return `Next: ask your agent to fix this with the details from \`${detailsCommand}\`.`;
  if (needsAgent)
    return `Next: run \`${invocation} setup\` to connect your AI agent to REA.`;
  return connected
    ? `Next: ask your agent something like "${SETUP_EXAMPLE_REQUEST}"`
    : "Everything you asked about is ready.";
};

export const doctorSummary = (
  report: DoctorReport,
  { invocation, tools }: DoctorSummaryContext,
): string => {
  const { scope, availableProviders, identity } = report;
  const auditWide = scope.mode === "audit-wide";
  const detailsCommand = [
    `${invocation} doctor`,
    ...doctorScopeArguments(scope).map((argument) =>
      doctorShellArgument(argument, tools.platform),
    ),
    "--json",
  ].join(" ");
  const connected =
    identity === undefined
      ? undefined
      : [
          ...new Set(
            identity.registrations
              .filter(
                ({ client, state }) =>
                  state === "aligned" &&
                  (scope.clients.length === 0 ||
                    scope.clients.includes(client)),
              )
              .map(({ client }) => client),
          ),
        ];
  const hasAgent = connected !== undefined && connected.length > 0;
  const needsAgent = auditWide && connected?.length === 0;
  const problems = reportedProblems(report);
  const lines = ["REA check", ""];
  if (report.checks.some(({ name, ok }) => name === "node" && ok))
    lines.push("✓  REA runs on this computer.");
  if (hasAgent)
    lines.push(
      `✓  Agents that can use REA: ${humanList(connected.map(clientDisplayName))}.`,
    );
  else if (needsAgent) lines.push("!  No AI agent can use REA yet.");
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
    availableProviders.length === 0 &&
    (report.configured_scope === undefined ||
      report.configured_scope.providers.length === 0)
  )
    lines.push(`-  Optional: ${addAnalysisToolMessage(tools)}`);
  lines.push(
    "",
    nextStep(problems, hasAgent, needsAgent, invocation, detailsCommand),
    `All details: \`${detailsCommand}\``,
  );
  return `${lines.join("\n")}\n`;
};
