import type { BrowserExclusionReason } from "../domain/browserCompleteness.js";
import { err, ok, type Result } from "../domain/result.js";
import { cdpStringValue, recordValue } from "./CdpCaptureValues.js";

export interface CdpWorkerRelationships {
  readonly openerTargetId: string | null;
  readonly parentFrameId: string | null;
}

export interface CdpWorkerTarget extends CdpWorkerRelationships {
  readonly kind: "worker";
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
  readonly attached: boolean;
}

export const parseCdpWorkerTarget = (
  input: unknown,
): Result<
  CdpWorkerTarget | { readonly kind: "non_worker" },
  { readonly _tag: "InvalidWorkerTarget" }
> => {
  const target = recordValue(input);
  const type = cdpStringValue(target?.type);
  if (target === undefined || type === undefined || type === "")
    return err({ _tag: "InvalidWorkerTarget" });
  if (!type.includes("worker")) return ok({ kind: "non_worker" });
  const targetId = cdpStringValue(target.targetId);
  const url = cdpStringValue(target.url);
  const openerTargetId = cdpStringValue(target.openerId);
  const parentFrameId = cdpStringValue(target.parentFrameId);
  if (
    targetId === undefined ||
    targetId === "" ||
    url === undefined ||
    typeof target.attached !== "boolean" ||
    (target.openerId !== undefined &&
      (openerTargetId === undefined || openerTargetId === "")) ||
    (target.parentFrameId !== undefined &&
      (parentFrameId === undefined || parentFrameId === ""))
  )
    return err({ _tag: "InvalidWorkerTarget" });
  return ok({
    kind: "worker",
    targetId,
    type,
    url,
    attached: target.attached,
    openerTargetId: openerTargetId ?? null,
    parentFrameId: parentFrameId ?? null,
  });
};

export type CdpWorkerTargetOwnership = "selected" | "foreign" | "unknown";

export const workerTargetOwnership = (
  relationships: CdpWorkerRelationships,
  selectedTargetId: string,
  frameIds: ReadonlySet<string>,
): CdpWorkerTargetOwnership => {
  const { openerTargetId, parentFrameId } = relationships;
  if (
    openerTargetId === selectedTargetId ||
    (parentFrameId !== null && frameIds.has(parentFrameId))
  )
    return "selected";
  return openerTargetId === null && parentFrameId === null
    ? "unknown"
    : "foreign";
};

export const observedWorkerTarget = (
  entry: unknown,
  targetId: string,
  frameIds: ReadonlySet<string>,
):
  | (CdpWorkerTarget & { readonly ownership: CdpWorkerTargetOwnership })
  | "invalid_protocol_value"
  | undefined => {
  const parsed = parseCdpWorkerTarget(entry);
  if (!parsed.ok) return "invalid_protocol_value";
  const target = parsed.value;
  if (target.kind === "non_worker") return undefined;
  return {
    ...target,
    ownership: workerTargetOwnership(target, targetId, frameIds),
  };
};

export const admitWorkerTarget = <T>(
  target: Pick<CdpWorkerTarget, "url"> & {
    readonly ownership: CdpWorkerTargetOwnership;
  },
  scope: Result<T, BrowserExclusionReason>,
): Result<T, BrowserExclusionReason> => {
  if (target.ownership === "foreign") return err("out_of_target_scope");
  if (!scope.ok && target.url !== "") return scope;
  if (target.ownership === "unknown") return err("unattributed_target");
  return scope;
};
