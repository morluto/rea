import { escapeJsonPointerToken } from "../../domain/jsonPointer.js";
import { ResponseBodyCleanup } from "../../providers/ResponseBodyCleanup.js";
import type {
  EnvironmentStateStore,
  StateSnapshot,
} from "../../application/environment/environmentStateStore.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import type { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { jsonByteLength } from "../../domain/jsonSerialization.js";
import {
  CANCELLED,
  DEFAULT_STATE_INTAKE,
  invalidParams,
  partDocument,
  type RpcError,
  type StateIntake,
} from "./stateIntake.js";
import { isRecord } from "../../kernel/isRecord.js";

export type RpcOutcome =
  | { readonly result: unknown; readonly resultBytes?: number }
  | { readonly error: RpcError; readonly resultBytes?: never };

export type RpcMethods = (
  method: string,
  params: unknown,
  signal?: AbortSignal,
) => Promise<RpcOutcome | undefined>;

const documentError = (error: AnalysisInputError): RpcError => {
  const issue = error.issues[0];
  const pointer = (issue?.path ?? [])
    .map((segment) => `/${escapeJsonPointerToken(String(segment))}`)
    .join("");
  return invalidParams(
    `${pointer === "" ? "the document" : pointer} ${issue?.message ?? "is not a rea-state/v1 document"}`,
    pointer,
  );
};

interface CallContext {
  readonly store: EnvironmentStateStore;
  readonly intake: StateIntake;
  readonly cancel: AbortSignal;
  readonly files: ArtifactResourceScope;
  readonly responses: ResponseBodyCleanup;
}

const addState = async (
  { store, intake, cancel, files, responses }: CallContext,
  params: unknown,
): Promise<RpcOutcome> => {
  const parts = isRecord(params) ? params.parts : undefined;
  if (!Array.isArray(parts) || parts.length !== 1)
    return { error: invalidParams("data/add takes exactly one part") };
  const document = await partDocument(
    parts[0],
    intake,
    cancel,
    files,
    responses,
  );
  if (!document.ok) return { error: document.error };
  if (cancel.aborted) return { error: CANCELLED };
  const replaced = store.replaceOwnedDocument(document.value);
  return replaced.ok
    ? { result: {} }
    : { error: documentError(replaced.error) };
};

type Method = (
  context: CallContext,
  params: unknown,
) => RpcOutcome | Promise<RpcOutcome>;

const stateResult = (data: StateSnapshot | null) => ({
  parts: [{ kind: "data", data }],
});

const STATE_RESULT_FRAME_BYTES =
  jsonByteLength(stateResult(null)) - jsonByteLength(null);

const METHODS: ReadonlyMap<string, Method> = new Map<string, Method>([
  [
    "data/reset",
    ({ store }) => {
      store.reset();
      return { result: {} };
    },
  ],
  ["data/add", addState],
  [
    "data/get",
    ({ store }) => ({
      result: stateResult(store.snapshot()),
      resultBytes: STATE_RESULT_FRAME_BYTES + store.byteLength(),
    }),
  ],
]);

export const stateDataPlane = (
  store: EnvironmentStateStore,
  intake: StateIntake = DEFAULT_STATE_INTAKE,
  stopped: AbortSignal = new AbortController().signal,
  files: ArtifactResourceScope = new ArtifactResourceScope(),
  responses: ResponseBodyCleanup = new ResponseBodyCleanup(
    "state response body",
  ),
): RpcMethods => {
  let previous: Promise<unknown> = Promise.resolve();
  return (method, params, signal) => {
    const run = METHODS.get(method);
    if (run === undefined) return Promise.resolve(undefined);
    const cancel =
      signal === undefined ? stopped : AbortSignal.any([stopped, signal]);
    const next = previous.then(() =>
      cancel.aborted
        ? { error: CANCELLED }
        : run({ store, intake, cancel, files, responses }, params),
    );
    previous = next.catch(() => undefined);
    return next;
  };
};
