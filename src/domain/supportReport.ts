import { z } from "zod";
import {
  DOCTOR_PROVIDER_IDS,
  type DoctorProviderId,
} from "./doctorProviderIds.js";

const version = z
  .string()
  .regex(
    /^v?\d+(?:[-.](?:\d+|alpha|beta|rc|generic|amd64|x86_64|arm64|microsoft|standard|WSL2|linux|arch|lts|cloud|azure|aws|el\d+))*$/iu,
  );
const redacted = "[redacted]";
const diagnosticVersion = z.union([version, z.literal(redacted)]);
const clientId = z.string().regex(/^(?!ghp_)[a-z]+(?:_[a-z]+)*$/u);
const providerId = z.enum(DOCTOR_PROVIDER_IDS);
const skillState = z.enum([
  "aligned",
  "stale",
  "missing",
  "unmanaged",
  "unknown",
]);
const clientState = skillState.or(z.enum(["manual", "invalid", "disabled"]));
const checkName = z.enum([
  "unknown",
  "configuration",
  "platform",
  "architecture",
  "installation",
  "version",
  "headless",
  "native_decompiler",
  "java",
  "native_authority",
  "existing_project",
  "temp_directory",
  "registration",
  "private_workspace",
  "cache",
  "hopper",
  "hopper-shared-libraries",
  "hopper-startup-timeout",
  "hopper-version",
  "hopper-demo-runtime",
  "hopper-python",
  "desktop_build-host",
  "desktop_build-node",
  "desktop_build-ps",
  "desktop_build-docker",
  "desktop_build-docker-daemon",
  "desktop_build-disk",
  "desktop_build-agent-env",
  "desktop_build-archive",
  "desktop_build-registration",
  "desktop_build-skill",
  "desktop_build-solve-endpoint",
  "desktop_build-leftover-containers",
]);
const classification = z.enum([
  "healthy",
  "missing_dependency",
  "runtime_failure",
  "unsupported_host",
  "unsupported_target",
  "missing_analysis_engine",
  "unknown",
  "config_drift",
]);
const omitted = [
  "environment",
  "target_paths",
  "credentials",
  "usernames",
  "private_paths",
] as const;
const request = z.strictObject({
  clients: z.array(clientId),
  providers: z.array(providerId),
  skill: z.boolean(),
});

export const supportReportSchema = z
  .strictObject({
    schema: z.literal("rea.support_report"),
    schema_version: z.literal(1),
    generated_at: z.iso.datetime(),
    rea: z.strictObject({
      version: diagnosticVersion,
      sdk: z.strictObject({
        server: diagnosticVersion,
        client_test: diagnosticVersion.optional(),
        core: diagnosticVersion.optional(),
      }),
    }),
    runtime: z.strictObject({
      name: z.enum(["node", "bun"]),
      version: diagnosticVersion,
      platform: z.enum([
        "aix",
        "android",
        "darwin",
        "freebsd",
        "haiku",
        "linux",
        "openbsd",
        "sunos",
        "win32",
        "cygwin",
        "netbsd",
      ]),
      arch: z.enum([
        "arm",
        "arm64",
        "ia32",
        "loong64",
        "mips",
        "mipsel",
        "ppc",
        "ppc64",
        "riscv64",
        "s390",
        "s390x",
        "x64",
      ]),
      os_release: diagnosticVersion,
    }),
    requested_checks: request,
    checks: z.strictObject({
      clients: z
        .array(z.strictObject({ client: clientId, state: clientState }))
        .optional(),
      providers: z
        .array(
          z.strictObject({
            id: providerId,
            available: z.boolean().nullable(),
            version: diagnosticVersion.optional(),
            checks: z.array(
              z.strictObject({
                name: checkName,
                ok: z.boolean(),
                classification,
              }),
            ),
          }),
        )
        .optional(),
      skill: z.strictObject({ state: skillState }).optional(),
    }),
    redaction: z.strictObject({
      applied: z.literal(true),
      omitted_by_default: z
        .array(z.enum(omitted))
        .length(omitted.length)
        .refine((items) => new Set(items).size === omitted.length),
    }),
  })
  .refine(
    ({ requested_checks: scope, checks }) =>
      (scope.clients.length === 0
        ? checks.clients === undefined
        : checks.clients?.length === scope.clients.length &&
          checks.clients.every(
            ({ client }, index) => client === scope.clients[index],
          )) &&
      (scope.providers.length === 0
        ? checks.providers === undefined
        : checks.providers?.length === scope.providers.length &&
          checks.providers.every(
            ({ id }, index) => id === scope.providers[index],
          )) &&
      scope.skill === (checks.skill !== undefined),
  );

export type SupportReport = z.infer<typeof supportReportSchema>;

export interface SupportRedaction {
  readonly homeDirectory?: string;
  readonly username?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export const redactSupportText = (
  text: string,
  context: SupportRedaction = {},
): string => {
  const normalized = text.toLowerCase();
  if (
    !version.safeParse(text).success ||
    (context.homeDirectory &&
      normalized.includes(context.homeDirectory.toLowerCase())) ||
    (context.username && normalized.includes(context.username.toLowerCase())) ||
    Object.values(context.environment ?? {}).includes(text)
  )
    return redacted;
  return text;
};

export interface SupportReportInput extends SupportRedaction {
  readonly generatedAt: string;
  readonly rea: {
    readonly version: string;
    readonly sdk: Readonly<Record<string, string>> & {
      readonly server: string;
    };
  };
  readonly runtime: {
    readonly name: string;
    readonly version: string;
    readonly platform: string;
    readonly arch: string;
    readonly os_release: string;
  };
  readonly requestedChecks: {
    readonly clients: readonly string[];
    readonly providers: readonly DoctorProviderId[];
    readonly skill: boolean;
  };
  readonly clients: readonly {
    readonly client: string;
    readonly state: string;
  }[];
  readonly providers: readonly {
    readonly id: string;
    readonly available: boolean | null;
    readonly providerVersion?: string | null;
    readonly checks?: readonly {
      readonly name: string;
      readonly ok: boolean;
      readonly classification: string;
    }[];
  }[];
  readonly skillState?: string;
}

export const buildSupportReport = (
  input: SupportReportInput,
): SupportReport => {
  const { rea, runtime, requestedChecks: scope } = input;
  const sanitize = (value: string) => redactSupportText(value, input);
  return supportReportSchema.parse({
    schema: "rea.support_report",
    schema_version: 1,
    generated_at: input.generatedAt,
    rea: {
      version: sanitize(rea.version),
      sdk: {
        server: sanitize(rea.sdk.server),
        ...(rea.sdk.client_test === undefined
          ? {}
          : { client_test: sanitize(rea.sdk.client_test) }),
        ...(rea.sdk.core === undefined ? {} : { core: sanitize(rea.sdk.core) }),
      },
    },
    runtime: {
      name: runtime.name,
      version: sanitize(runtime.version),
      platform: runtime.platform,
      arch: runtime.arch,
      os_release: sanitize(runtime.os_release),
    },
    requested_checks: {
      clients: scope.clients,
      providers: scope.providers,
      skill: scope.skill,
    },
    checks: {
      ...(scope.clients.length === 0
        ? {}
        : {
            clients: scope.clients.map((client) => ({
              client,
              state:
                clientState.safeParse(
                  input.clients.find((entry) => entry.client === client)?.state,
                ).data ?? "unknown",
            })),
          }),
      ...(scope.providers.length === 0
        ? {}
        : {
            providers: scope.providers.map((id) => {
              const provider = input.providers.find((entry) => entry.id === id);
              return {
                id,
                available: provider?.available ?? null,
                ...(provider?.providerVersion == null
                  ? {}
                  : { version: sanitize(provider.providerVersion) }),
                checks: (provider?.checks ?? []).map((check) => ({
                  name: checkName.safeParse(check.name).data ?? "unknown",
                  ok: check.ok,
                  classification:
                    classification.safeParse(check.classification).data ??
                    "unknown",
                })),
              };
            }),
          }),
      ...(scope.skill
        ? {
            skill: {
              state: skillState.safeParse(input.skillState).data ?? "unknown",
            },
          }
        : {}),
    },
    redaction: { applied: true, omitted_by_default: omitted },
  });
};
