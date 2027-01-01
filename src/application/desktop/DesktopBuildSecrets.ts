import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  ArtifactResourceRetryFailure,
  artifactFileCancellationError,
  artifactReadCancelledBy,
  bindArtifactFileCleanup,
} from "../../resources/index.js";
import type { BuildSource } from "../../domain/desktop/appBuild.js";
import {
  AnalysisInputError,
  cancelledBy,
  carriedReason,
} from "../../domain/analysisErrorCore.js";
import {
  buildSecretHandleSchema,
  isScannableSecret,
  MAX_SETTING_CHARACTERS,
  redactSecrets,
  redactSecretsInJson,
  type KnownSecret,
} from "../../domain/desktop/buildSecrets.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { err, ok, type Result } from "../../domain/result.js";
import { compositeKey } from "../../domain/unicodeCodePointOrder.js";
import type {
  AgentEnvComputer,
  DriverResult,
} from "../../desktop/AgentEnvComputer.js";
import { AGENTENV_PROVIDER } from "../../desktop/AgentEnvProviderIdentity.js";
import {
  listBuildSecretHandles,
  readBuildSecretFile,
  writeBuildSecretFile,
} from "../../desktop/BuildSecretFiles.js";

const ACT = "act_on_build_computer";
const START = "start_build_computer";
const EXPORT = "export_build_environment";
const MAX_KEPT_HANDLES = 99;

export class DesktopBuildSecrets {
  readonly #seen = new Map<string, Set<string>>();
  readonly #resources = new ArtifactResourceScope();
  #hasDeclaredSecret = false;

  constructor(readonly directory: string) {}

  #cleanupFailure(cause: ArtifactResourceRetryFailure): AnalysisError {
    const error = new ProviderAdapterError(
      AGENTENV_PROVIDER,
      "build_secret_file",
      {
        userMessage: "Could not clean up retained build secret files.",
        cleanup: {
          reason: "Secret file cleanup failed.",
          resources: cause.cleanup?.resources ?? [],
        },
      },
    );
    bindArtifactFileCleanup(cause, error);
    return error;
  }

  async #run<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
    operationName = "build_secret_file",
  ): Promise<T> {
    try {
      return await this.#resources.run(
        operation,
        signal,
        signal === undefined
          ? undefined
          : (reason) => {
              throw cancelledBy(operationName, carriedReason(reason));
            },
      );
    } catch (cause: unknown) {
      if (cause instanceof ArtifactResourceRetryFailure)
        throw signal?.aborted === true
          ? cancelledBy(operationName, carriedReason(signal.reason))
          : this.#cleanupFailure(cause);
      if (
        artifactReadCancelledBy(cause, signal) &&
        cause instanceof ArtifactReaderFailure
      )
        throw artifactFileCancellationError(operationName, cause);
      throw cause;
    }
  }

  async resolve(
    handle: string,
    use: "typed" | "setting" = "typed",
    signal?: AbortSignal,
    operation = "build_secret_file",
  ): Promise<Result<string, string | AnalysisError>> {
    let read: Result<string, string>;
    try {
      read = await this.#run(
        () =>
          readBuildSecretFile(this.directory, handle, {
            ...(use === "setting"
              ? { maxCharacters: MAX_SETTING_CHARACTERS, minCharacters: 0 }
              : {}),
            resources: this.#resources,
            ...(signal === undefined ? {} : { signal }),
            onCloseFailureValue: (value) => this.#remember(handle, value),
          }),
        signal,
        operation,
      );
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err(cause);
      throw cause;
    }
    if (read.ok) this.#remember(handle, read.value);
    return read;
  }

  async keep(
    handle: string,
    bytes: Buffer,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!buildSecretHandleSchema.safeParse(handle).success)
      throw new ProviderAdapterError(AGENTENV_PROVIDER, "build_secret_file", {
        userMessage: `The computer named ${JSON.stringify(handle)} as a withheld file's handle, which is not a secret's handle; REA kept nothing.`,
        remediationAction:
          "Export again; a handle is lowercase letters, digits, dot, dash and underscore, at most 63 characters.",
      });
    const value = bytes.toString("base64");
    for (let count = 1; count <= MAX_KEPT_HANDLES; count += 1) {
      const candidate = count === 1 ? handle : `${handle}-${String(count)}`;
      if (!buildSecretHandleSchema.safeParse(candidate).success) break;
      let written: boolean;
      try {
        written = await this.#run(
          () =>
            writeBuildSecretFile(
              this.directory,
              candidate,
              value,
              this.#resources,
              signal,
            ),
          signal,
          EXPORT,
        );
      } catch (cause: unknown) {
        this.#remember(candidate, value);
        throw cause;
      }
      if (written) {
        this.#remember(candidate, value);
        return candidate;
      }
      const held = await this.resolve(candidate, "setting", signal, EXPORT);
      if (!held.ok && held.error instanceof AnalysisError) throw held.error;
      if (held.ok && held.value === value) return candidate;
    }
    throw new ProviderAdapterError(AGENTENV_PROVIDER, "build_secret_file", {
      userMessage: `REA has no handle free to keep a withheld file as, from ${handle} on, in ${this.directory}.`,
      remediationAction:
        "Ask the person to delete the secret files of builds they no longer witness, then export again.",
    });
  }

  async close(): Promise<void> {
    try {
      await this.#resources.close();
    } catch (cause: unknown) {
      if (cause instanceof ArtifactResourceRetryFailure)
        throw this.#cleanupFailure(cause);
      throw cause;
    }
  }

  #remember(handle: string, value: string): void {
    this.#hasDeclaredSecret = true;
    if (!isScannableSecret(value)) return;
    const values = this.#seen.get(handle) ?? new Set<string>();
    values.add(value);
    this.#seen.set(handle, values);
  }

  get hasDeclaredSecret(): boolean {
    return this.#hasDeclaredSecret;
  }

  #known(): KnownSecret[] {
    return [...this.#seen].flatMap(([handle, values]) =>
      [...values].map((value) => ({ handle, value })),
    );
  }

  readonly redact = (text: string): string =>
    this.#seen.size === 0 ? text : redactSecrets(text, this.#known());

  readonly redactJson = (value: JsonValue): JsonValue =>
    redactSecretsInJson(value, this.#known());

  async all(signal?: AbortSignal): Promise<KnownSecret[]> {
    if (signal?.aborted) throw cancelledBy("export_build_environment", signal);
    let handles: string[];
    try {
      handles = await listBuildSecretHandles(this.directory);
    } catch (cause: unknown) {
      throw new AnalysisInputError("export_build_environment", {
        userMessage: `REA cannot check the declared secrets in ${this.directory}.`,
        remediationAction:
          "Make the secrets folder readable and retry the export.",
        cause,
      });
    }
    const read: { handle: string; file: Result<string, string> }[] = [];
    for (const handle of handles)
      read.push({
        handle,
        file: await this.#run(
          () =>
            readBuildSecretFile(this.directory, handle, {
              searchOnly: true,
              maxCharacters: MAX_SETTING_CHARACTERS,
              minCharacters: 0,
              resources: this.#resources,
              ...(signal === undefined ? {} : { signal }),
              onCloseFailureValue: (value) => this.#remember(handle, value),
            }),
          signal,
          EXPORT,
        ),
      });
    if (signal?.aborted) throw cancelledBy("export_build_environment", signal);
    const refused = read.find(({ file }) => !file.ok);
    if (refused !== undefined && !refused.file.ok)
      throw new AnalysisInputError("export_build_environment", {
        userMessage: `REA cannot check the declared secret ${refused.handle}: ${refused.file.error}`,
        remediationAction:
          "Repair or remove the secret file, then retry the export.",
      });
    const known = this.#known();
    const held = new Set(
      known.map(({ handle, value }) => compositeKey([handle, value])),
    );
    return [
      ...known,
      ...read.flatMap(({ handle, file }) =>
        file.ok &&
        isScannableSecret(file.value) &&
        !held.has(compositeKey([handle, file.value]))
          ? [{ handle, value: file.value }]
          : [],
      ),
    ];
  }
}

const notTyped = (handle: string, signal: AbortSignal): AnalysisError =>
  signal.aborted
    ? cancelledBy(ACT, signal)
    : new ProviderAdapterError(AGENTENV_PROVIDER, ACT, {
        userMessage: `The computer did not type the secret ${handle}; REA does not show its answer, which could quote the secret.`,
        remediationAction:
          "Take a screenshot to see where the focus is, click into the field, and type the secret again; if it fails again, ask the person to check that the secret's file holds only characters a keyboard types.",
      });

const delivered = (
  handle: string,
  structured: DriverResult["structured"],
): Readonly<Record<string, JsonValue>> => ({
  summary: `Typed the secret ${handle}`,
  ...Object.fromEntries(
    ["applied", "delivery", "others_since_frame"].flatMap((field) => {
      const value = structured?.[field];
      return value === undefined ? [] : [[field, value]];
    }),
  ),
});

interface TypedSecret {
  readonly value: {
    readonly computer_id: string;
    readonly action: "type_secret";
    readonly action_index: number;
    readonly result: Readonly<Record<string, JsonValue>>;
  };
  readonly content: DriverResult["content"];
}

export const typeSecret = async (
  secrets: DesktopBuildSecrets,
  computer: Pick<AgentEnvComputer, "callTool">,
  handle: string,
  signal: AbortSignal,
): Promise<{
  readonly outcome: "applied" | "refused" | "failed";
  readonly answer: (
    computerId: string,
    actionIndex: number,
  ) => Result<TypedSecret, AnalysisError>;
}> => {
  const refusal = (outcome: "refused" | "failed", error: AnalysisError) => ({
    outcome,
    answer: () => err(error),
  });
  const value = await secrets.resolve(handle, "typed", signal, ACT);
  if (!value.ok)
    return refusal(
      "refused",
      value.error instanceof AnalysisError
        ? value.error
        : new AnalysisInputError(ACT, {
            userMessage: `REA did not type the secret ${handle}: ${value.error}`,
            remediationAction: `Ask the person to write the secret, and nothing else, in ${secrets.directory}/${handle} on this host, readable only by them (chmod 600), then type it again. Never ask for the secret itself.`,
            conformsToInputContract: true,
          }),
    );
  let answer: DriverResult;
  try {
    answer = await computer.callTool(
      "computer_type",
      { text: value.value },
      signal,
    );
  } catch {
    return refusal("failed", notTyped(handle, signal));
  }
  if (answer.isError) return refusal("refused", notTyped(handle, signal));
  const result = delivered(handle, answer.structured);
  return {
    outcome: "applied",
    answer: (computerId, actionIndex) =>
      ok({
        value: {
          computer_id: computerId,
          action: "type_secret",
          action_index: actionIndex,
          result,
        },
        content: [{ type: "text", text: `${String(result.summary)}.` }],
      }),
  };
};

export const settingsEnvironment = async (
  secrets: DesktopBuildSecrets,
  source: BuildSource,
  signal?: AbortSignal,
): Promise<Result<Record<string, string>, AnalysisError>> => {
  const values: Record<string, string> = {};
  const named = source.kind === "bundle" ? (source.settings ?? {}) : {};
  for (const [variable, handle] of Object.entries(named)) {
    const value = await secrets.resolve(handle, "setting", signal, START);
    if (!value.ok)
      return err(
        value.error instanceof AnalysisError
          ? value.error
          : new AnalysisInputError(START, {
              userMessage: `REA cannot supply ${variable}: ${value.error}`,
              remediationAction:
                "Name the handle the export's withheld_files gives, or ask the person to write the value, the file's bytes in base64, in that secret's file.",
              conformsToInputContract: true,
            }),
      );
    values[variable] = value.value;
  }
  return ok(values);
};
