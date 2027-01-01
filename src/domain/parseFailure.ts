import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import { err, ok, type Result } from "./result.js";
import type {
  FormatTargetFailure,
  FormatTargetFailureKind,
  TargetFailureFacts,
  TruncatedExtent,
} from "./targetFailure.js";

export type ParseFailureKind = FormatTargetFailureKind | "limit";

export type LimitRef = {
  readonly name: string;
  readonly maximum: number;
} & (
  | { readonly required?: number | bigint; readonly lowerBound?: never }
  | { readonly required?: never; readonly lowerBound: number }
);

export const reportedParseLimit = ({
  name,
  maximum,
  required,
  lowerBound,
}: LimitRef) => ({
  boundary: name,
  maximum,
  ...(lowerBound === undefined ? {} : { lower_bound: lowerBound }),
  ...(required === undefined
    ? {}
    : { required: typeof required === "bigint" ? String(required) : required }),
});

export type ParseFailure =
  | FormatTargetFailure
  | (TargetFailureFacts & {
      readonly kind: "limit";
      readonly limit: LimitRef;
    });

export class ParseFailureError<
  Kind extends ParseFailureKind = ParseFailureKind,
> extends Error {
  readonly _tag = "ParseFailureError";

  constructor(
    readonly failure: Extract<ParseFailure, { readonly kind: Kind }>,
    options?: ErrorOptions,
  ) {
    super(failure.detail, options);
    this.name = "ParseFailureError";
  }

  get kind(): Kind {
    return this.failure.kind as Kind;
  }
}

type ParseFailureSite = Pick<TargetFailureFacts, "offset" | "field"> & {
  readonly cause?: unknown;
};

const failureWith = <Kind extends ParseFailureKind>(
  failure: Extract<ParseFailure, { readonly kind: Kind }>,
  cause: unknown,
): ParseFailureError<Kind> =>
  new ParseFailureError(failure, cause === undefined ? undefined : { cause });

export const unrecognizedInput = (
  format: string,
  detail: string,
  { cause, ...at }: ParseFailureSite = {},
): ParseFailureError<"unrecognized"> =>
  failureWith({ kind: "unrecognized", format, detail, ...at }, cause);

export const malformedInput = (
  format: string,
  detail: string,
  { cause, ...at }: ParseFailureSite = {},
): ParseFailureError<"malformed"> =>
  failureWith({ kind: "malformed", format, detail, ...at }, cause);

export const truncatedInput = (
  format: string,
  detail: string,
  {
    cause,
    extent,
    ...at
  }: ParseFailureSite & { readonly extent?: TruncatedExtent } = {},
): ParseFailureError<"truncated"> =>
  failureWith(
    {
      kind: "truncated",
      format,
      detail,
      ...at,
      ...(extent === undefined ? {} : { extent }),
    },
    cause,
  );

export const unsupportedInput = (
  format: string,
  detail: string,
  {
    cause,
    undecodedContent = false,
    ...at
  }: ParseFailureSite & { readonly undecodedContent?: boolean } = {},
): ParseFailureError<"unsupported"> =>
  failureWith(
    { kind: "unsupported", format, detail, ...at, undecodedContent },
    cause,
  );

export const decodeLimit = (
  format: string,
  detail: string,
  limit: LimitRef,
  { cause, ...at }: ParseFailureSite = {},
): ParseFailureError<"limit"> =>
  failureWith({ kind: "limit", format, detail, ...at, limit }, cause);

export type HostRangeErrorKind = "stack-overflow" | "host-capacity";

export const hostCapacityFacts = (cause: unknown) => {
  const code = reportedSystemCode(cause);
  const stringLimit =
    code === "ERR_STRING_TOO_LONG" ||
    (cause instanceof RangeError && cause.message === "Invalid string length");
  return { code, stringLimit };
};

export const hostRangeErrorKind = (
  cause: unknown,
): HostRangeErrorKind | undefined => {
  if (!(cause instanceof Error)) return undefined;
  const { code, stringLimit } = hostCapacityFacts(cause);
  if (stringLimit || code === "ERR_BUFFER_TOO_LARGE") return "host-capacity";
  if (!(cause instanceof RangeError)) return undefined;
  if (cause.message === "Maximum call stack size exceeded")
    return "stack-overflow";
  if (
    cause.message === "Array buffer allocation failed" ||
    cause.message === "Invalid array length" ||
    cause.message.startsWith("Invalid typed array length")
  )
    return "host-capacity";
  return undefined;
};

export const isHostLimitFailure = (cause: unknown): boolean => {
  const kind = hostRangeErrorKind(cause);
  return kind === "stack-overflow" || kind === "host-capacity";
};

export const parseFailureFromCause = (
  cause: unknown,
): ParseFailureError | undefined => {
  if (cause instanceof ParseFailureError) return cause;
  return undefined;
};

export const captureParseFailure = <T>(
  read: () => T,
): Result<T, ParseFailureError> => {
  try {
    return ok(read());
  } catch (cause) {
    const failure = parseFailureFromCause(cause);
    if (failure === undefined) throw cause;
    return err(failure);
  }
};
