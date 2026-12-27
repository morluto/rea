import { throwIfElectronInspectionCancelled } from "./CdpCaptureValues.js";
import type { AsarHeaderAdmission } from "../config/asarHeaderAdmission.js";
import type {
  ElectronPageInspection,
  InspectElectronPageInput,
} from "../domain/javascript/electronObservation.js";
import type { CdpConnection } from "./CdpConnection.js";
import { CdpCaptureCompleteness } from "./CdpCaptureCompleteness.js";
import type { CdpEndpointTarget } from "./CdpEndpoint.js";
import {
  authorizedElectronFile,
  type ElectronFileScope,
} from "./ElectronFileScope.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { admitWorkerTarget, observedWorkerTarget } from "./CdpWorkerTarget.js";
import { err, ok } from "../domain/result.js";
import { observeCdpFrameTargetCoverage } from "./CdpFrameTargetCoverage.js";

export const electronFrameSections = [
  "frames",
  "dom",
  "scripts",
  "script_sources",
  "resources",
] as const;

export const captureElectronWorkers = async (input: {
  readonly connection: CdpConnection;
  readonly signal?: AbortSignal;
  readonly target: CdpEndpointTarget;
  readonly request: InspectElectronPageInput;
  readonly frameIds: ReadonlySet<string>;
  readonly completeness: CdpCaptureCompleteness;
  readonly limitations: string[];
  readonly asarHeaderAdmission: AsarHeaderAdmission;
  readonly files?: ElectronFileScope;
}): Promise<ElectronPageInspection["workers"]> => {
  const result = await observeCdpFrameTargetCoverage(
    input,
    input.target.id,
    input.frameIds,
    input.completeness,
    input.limitations,
    electronFrameSections,
  );
  if (!result.ok) {
    if (result.error._tag === "CdpMalformedReply")
      input.completeness.exclude("workers", "invalid_protocol_value", null);
    else input.completeness.unavailable("workers");
    return [];
  }
  const workers: ElectronPageInspection["workers"] = [];
  const { targetInfos } = result.value;
  for (const entry of targetInfos) {
    throwIfElectronInspectionCancelled(input.signal);
    const target = observedWorkerTarget(entry, input.target.id, input.frameIds);
    if (target === undefined) continue;
    if (target === "invalid_protocol_value") {
      input.completeness.exclude("workers", target);
      continue;
    }
    const authorizedPath =
      target.ownership === "foreign"
        ? undefined
        : await authorizedElectronFile(
            target.url,
            input.signal,
            "inspect_electron_page",
            input.asarHeaderAdmission,
            input.files,
          );
    const admitted = admitWorkerTarget(
      target,
      authorizedPath === undefined
        ? err("out_of_target_scope")
        : ok(authorizedPath),
    );
    if (!admitted.ok) {
      input.completeness.exclude("workers", admitted.error);
      continue;
    }
    const path = admitted.value;
    workers.push({
      target_id: target.targetId,
      type: target.type,
      file_path: path,
      attached: target.attached,
      opener_target_id: target.openerTargetId,
      parent_frame_id: target.parentFrameId,
    });
  }
  return workers.sort((left, right) =>
    compareUnicodeCodePoints(left.target_id, right.target_id),
  );
};
