import {
  DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  type KubernetesAuditLogReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { kubernetesAuditLogMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import { createKubernetesAuditLogDecoder } from "../domain/linux/kubernetesAuditLog.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { AuditLogArtifactReader } from "./AuditLogArtifactReader.js";

export class KubernetesAuditLogArtifactReader extends AuditLogArtifactReader<"kubernetes-audit-log"> {
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: KubernetesAuditLogReaderLimits = DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  ) {
    super("kubernetes-audit-log", path, admitted, {
      label: "Kubernetes audit log",
      fileBytes: {
        parameter: "artifact_limits.kubernetes_audit_log.file_bytes",
        effective: limits.file_bytes,
      },
      schema: kubernetesAuditLogMetadataSchema,
      createDecoder: () => createKubernetesAuditLogDecoder(limits.line_bytes),
    });
  }
}
