import { z } from "zod";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";

import { currentClientRegistrationCommand } from "./ClientRegistrationIdentity.js";
import {
  readClientRegistrationInspections,
  type ClientRegistrationStatus,
} from "./ClientRegistrationStatus.js";
import { clientRefreshRefusal } from "./SetupClientConfiguration.js";
import { explicitSetupRegistrationEnvironment } from "./SetupRegistrationEnvironment.js";
import {
  existingSkillDestinations,
  type SkillPathIssue,
} from "./SetupSkill.js";
import type { SetupAction } from "./SetupTypes.js";
import type { Result } from "../domain/result.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import type { ClientSystemPaths } from "./SupportedClients.js";
import { errorMessage } from "../kernel/errorMessage.js";

export type UnresolvedMaintenanceClient = Pick<
  ClientRegistrationStatus,
  "client" | "config_path" | "state"
> & { readonly remediation: string };

export interface MaintenanceScope {
  readonly clients: readonly string[];
  readonly skill: boolean;
  readonly unresolved?: readonly UnresolvedMaintenanceClient[];
  readonly skillIssues?: readonly SkillPathIssue[];
  readonly skillDestinations?: readonly {
    readonly client: string;
    readonly path: string;
  }[];
}

export type IntegrationMaintenance =
  | {
      readonly status: "current";
      readonly plannedActions: readonly [];
      readonly unresolved?: readonly UnresolvedMaintenanceClient[];
    }
  | {
      readonly status: "planned";
      readonly scope: MaintenanceScope;
      readonly command: readonly string[];
      readonly plannedActions: readonly SetupAction[];
    }
  | {
      readonly status: "unavailable";
      readonly remediation: string;
      readonly scope?: MaintenanceScope;
    };

const setupPlanSchema = z.object({
  status: z.literal("planned"),
  plannedActions: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["configure_client", "install_skill"]),
      label: z.string(),
      target: z.string(),
      detail: z.string(),
      external: z.literal(false),
      operation: z.enum(["create", "update", "install"]),
      backupPath: z.string().optional(),
      targets: z
        .array(
          z.object({
            path: z.string(),
            operation: z.enum(["create", "update"]),
            backupPath: z.string().optional(),
          }),
        )
        .optional(),
      commands: z.array(z.string()).optional(),
    }),
  ),
});

const unresolvedRegistrationDetail = ({
  client,
  config_path,
  remediation,
}: UnresolvedMaintenanceClient): string =>
  `${client} (${config_path}): ${remediation}`;

export const unresolvedMaintenanceClients = (
  maintenance: IntegrationMaintenance,
): readonly UnresolvedMaintenanceClient[] =>
  (maintenance.status === "current"
    ? maintenance.unresolved
    : maintenance.scope?.unresolved) ?? [];

export const unresolvedMaintenanceRemediation = (
  unresolved: readonly UnresolvedMaintenanceClient[],
): string =>
  `REA did not maintain ${unresolved.length === 1 ? "one client" : `${String(unresolved.length)} clients`} whose registration it cannot update: ${unresolved.map(unresolvedRegistrationDetail).join(" ")}`;

const unavailableMaintenance = (
  remediation: string,
  scope: MaintenanceScope | undefined,
): IntegrationMaintenance => {
  const unresolved = scope?.unresolved ?? [];
  return {
    status: "unavailable",
    remediation:
      unresolved.length === 0
        ? remediation
        : `${remediation} ${unresolvedMaintenanceRemediation(unresolved)}`,
    ...(scope === undefined ? {} : { scope }),
  };
};

export interface MaintenanceInputs {
  readonly platform: NodeJS.Platform;
  readonly resources?: ArtifactResourceScope;
  readonly systemPaths?: ClientSystemPaths;
}

export const existingMaintenanceScope = async (
  home: string,
  entryPoint: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  { platform, resources, systemPaths }: MaintenanceInputs,
): Promise<MaintenanceScope> => {
  const registrations = await readClientRegistrationInspections(
    home,
    entryPoint,
    {
      platform,
      environment,
      evidence: "ownership",
      scope: "user",
      ...(resources === undefined ? {} : { resources }),
      ...(systemPaths === undefined ? {} : { systemPaths }),
    },
  );
  const clients: string[] = [];
  const unresolved: UnresolvedMaintenanceClient[] = [];
  const command = currentClientRegistrationCommand({
    platform,
    entrypointPath: entryPoint,
    environment,
  });
  const settings = explicitSetupRegistrationEnvironment(environment);
  for (const {
    status: registration,
    activation,
    client,
    readOnlyRegistration,
  } of registrations) {
    if (registration.state === "unknown" || registration.state === "invalid") {
      unresolved.push(registration);
      continue;
    }
    if (
      readOnlyRegistration === true ||
      activation !== "enabled" ||
      (registration.state !== "aligned" && registration.state !== "stale") ||
      registration.command_identity !== "owned"
    )
      continue;
    const refusal = await clientRefreshRefusal(client, settings, command, {
      platform,
      currentCommandPath: entryPoint,
      launcherEnvironment: environment,
      ...(resources === undefined ? {} : { resources }),
    });
    if (refusal !== undefined) {
      unresolved.push({
        ...registration,
        ...(refusal.alignment === "unknown" ? { state: "unknown" } : {}),
        remediation: refusal.remediation,
      });
      continue;
    }
    clients.push(registration.client);
  }
  const skills = await existingSkillDestinations(
    home,
    environment,
    platform,
    resources,
  );
  return {
    clients,
    skill: skills.destinations.length > 0,
    skillDestinations: skills.destinations,
    ...(skills.issues.length === 0 ? {} : { skillIssues: skills.issues }),
    ...(unresolved.length === 0 ? {} : { unresolved }),
  };
};

export const planIntegrationMaintenance = async (
  home: string,
  entryPoint: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  execute: (command: readonly string[]) => Promise<Result<string, string>>,
  inputs: MaintenanceInputs,
): Promise<IntegrationMaintenance> => {
  const { resources } = inputs;
  let scope: MaintenanceScope | undefined;
  try {
    scope = await existingMaintenanceScope(
      home,
      entryPoint,
      environment,
      inputs,
    );
    if ((scope.skillIssues?.length ?? 0) > 0)
      return unavailableMaintenance(
        `Integration maintenance is unresolved: ${(scope.skillIssues ?? [])
          .map(
            ({ client, path, detail }) =>
              `${client ?? "skill"} (${path}): ${detail}`,
          )
          .join(" ")}`,
        scope,
      );
    const current: IntegrationMaintenance = {
      status: "current",
      plannedActions: [],
      ...(scope.unresolved === undefined
        ? {}
        : { unresolved: scope.unresolved }),
    };
    const skillDestinations = scope.skillDestinations ?? [];
    if (scope.clients.length === 0 && !scope.skill) return current;
    const command = [
      process.execPath,
      entryPoint,
      "setup",
      ...scope.clients.flatMap((client) => ["--client", client]),
      ...skillDestinations.flatMap(({ client }) => ["--skill-client", client]),
      `--skill=${String(scope.skill)}`,
    ];
    const execution = await execute([...command, "--dry-run", "--json"]);
    if (!execution.ok) return unavailableMaintenance(execution.error, scope);
    const plan = setupPlanSchema.safeParse(JSON.parse(execution.value));
    if (!plan.success)
      return unavailableMaintenance(
        `The updated setup executable returned an invalid maintenance plan: ${plan.error.message}`,
        scope,
      );
    if (plan.data.plannedActions.length === 0) return current;
    const allowedIds = new Set(
      scope.clients.map((client) => `configure_client:${client}`),
    );
    const skillTargets = new Set(skillDestinations.map(({ path }) => path));
    if (
      plan.data.plannedActions.some((action) =>
        action.kind === "install_skill"
          ? !skillTargets.has(action.target)
          : !allowedIds.has(action.id),
      )
    )
      return unavailableMaintenance(
        "The updated setup plan included an integration outside the existing REA maintenance scope.",
        scope,
      );
    return {
      status: "planned",
      scope,
      command,
      plannedActions: plan.data.plannedActions.map(
        ({ backupPath, targets, commands, ...action }) => ({
          ...action,
          ...(backupPath === undefined ? {} : { backupPath }),
          ...(targets === undefined
            ? {}
            : {
                targets: targets.map(({ backupPath: targetBackup, ...t }) => ({
                  ...t,
                  ...(targetBackup === undefined
                    ? {}
                    : { backupPath: targetBackup }),
                })),
              }),
          ...(commands === undefined ? {} : { commands }),
        }),
      ),
    };
  } catch (cause: unknown) {
    if (resources === undefined && cause instanceof RegularFileCleanupFailure)
      throw cause;
    return unavailableMaintenance(errorMessage(cause), scope);
  }
};
