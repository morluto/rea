import { ParseFailureError } from "../../domain/parseFailure.js";
import type { ArtifactLimitBoundary } from "../../domain/artifactOperationError.js";
import type { ArtifactFixedLimit } from "../../resources/index.js";

export const CAPTURE_FORMAT = "web-network-capture";

export const CAPTURE_LIMITS = {
  "nesting-depth": {
    parameter: "max_nesting_depth",
    unit: "nesting levels",
    reply: "input-limit",
    expected: "maximum_capture_nesting",
  },
  "parser-nodes": {
    parameter: null,
    unit: "parser nodes",
    reply: null,
    expected: "maximum_parser_nodes",
  },
  "expanded-input": {
    parameter: "max_input_bytes",
    unit: "bytes",
    reply: "expanded-limit",
    expected: "maximum_expanded_capture_bytes",
  },
  "zip-member-count": {
    parameter: null,
    unit: "count",
    reply: "member-count",
    expected: "maximum_member_count",
  },
  "protobuf-body": {
    parameter: "max_input_bytes",
    unit: "bytes",
    reply: null,
    expected: "maximum_protobuf_body_bytes",
  },
  "protobuf-decoding": {
    parameter: "max_reply_bytes",
    unit: "bytes",
    reply: null,
    expected: "maximum_encoded_capture_bytes",
  },
} as const;
export type CaptureLimitName = keyof typeof CAPTURE_LIMITS;

type CaptureReplyLimitName = {
  [
    Name in CaptureLimitName
  ]: (typeof CAPTURE_LIMITS)[Name]["reply"] extends null
    ? never
    : (typeof CAPTURE_LIMITS)[Name]["parameter"] extends null
      ? never
      : Name;
}[CaptureLimitName];
const CAPTURE_REPLY_LIMITS = (
  Object.keys(CAPTURE_LIMITS) as CaptureLimitName[]
).filter(
  (name): name is CaptureReplyLimitName =>
    CAPTURE_LIMITS[name].reply !== null &&
    CAPTURE_LIMITS[name].parameter !== null,
);

export const captureLimitForReply = (
  reason: string,
): CaptureReplyLimitName | undefined =>
  CAPTURE_REPLY_LIMITS.find((name) => CAPTURE_LIMITS[name].reply === reason);

export interface CaptureFixedCeiling {
  readonly fixedAllowance: ArtifactFixedLimit;
  readonly boundary: ArtifactLimitBoundary;
}

export class CaptureFormatError extends ParseFailureError<
  "malformed" | "unsupported" | "limit"
> {
  constructor(
    kind: "malformed" | "unsupported",
    message: string,
    pointer?: string,
    cause?: unknown,
  );
  constructor(
    limit:
      | { readonly name: CaptureLimitName; readonly maximum: number }
      | CaptureFixedCeiling,
    message: string,
    pointer?: string,
  );
  constructor(
    kind:
      | "malformed"
      | "unsupported"
      | { readonly name: CaptureLimitName; readonly maximum: number }
      | CaptureFixedCeiling,
    message: string,
    pointer = "",
    cause?: unknown,
  ) {
    const field = pointer === "" ? {} : { field: pointer };
    super(
      kind === "malformed"
        ? { kind, format: CAPTURE_FORMAT, detail: message, ...field }
        : kind === "unsupported"
          ? {
              kind,
              format: CAPTURE_FORMAT,
              detail: message,
              undecodedContent: false,
              ...field,
            }
          : {
              kind: "limit",
              format: CAPTURE_FORMAT,
              detail: message,
              limit:
                "fixedAllowance" in kind
                  ? {
                      name: kind.fixedAllowance.name,
                      maximum: kind.fixedAllowance.limit,
                    }
                  : { name: kind.name, maximum: kind.maximum },
              ...field,
            },
      cause === undefined ? undefined : { cause },
    );
    this.name = "CaptureFormatError";
    this.ceiling =
      typeof kind === "object" && "fixedAllowance" in kind ? kind : undefined;
  }

  readonly ceiling: CaptureFixedCeiling | undefined;

  get pointer(): string {
    return this.failure.field ?? "";
  }

  get limit():
    | { readonly name: CaptureLimitName; readonly maximum: number }
    | undefined {
    return this.failure.kind === "limit" && this.ceiling === undefined
      ? {
          name: this.failure.limit.name as CaptureLimitName,
          maximum: this.failure.limit.maximum,
        }
      : undefined;
  }

  get replyReason():
    | "malformed"
    | "unsupported"
    | "decoder"
    | "input-limit"
    | "expanded-limit"
    | "member-count"
    | "fixed-limit" {
    if (this.ceiling !== undefined) return "fixed-limit";
    const { limit } = this;
    if (limit === undefined)
      return this.failure.kind === "unsupported" ? "unsupported" : "malformed";
    return CAPTURE_LIMITS[limit.name].reply ?? "decoder";
  }
}
