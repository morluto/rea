import {
  DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  type KubernetesAuditLogReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { kubernetesAuditLogMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import {
  KUBERNETES_AUDIT_LOG_MAX_FILE_BYTES,
  createKubernetesAuditLogDecoder,
} from "../domain/linux/kubernetesAuditLog.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { AuditLogArtifactReader } from "./AuditLogArtifactReader.js";

export class KubernetesAuditLogArtifactReader extends AuditLogArtifactReader<"kubernetes-audit-log"> {
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: KubernetesAuditLogReaderLimits = DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  ) {
    const lineBytes = limits.line_bytes;
    super("kubernetes-audit-log", path, admitted, {
      label: "Kubernetes audit log",
      maxFileBytes: KUBERNETES_AUDIT_LOG_MAX_FILE_BYTES,
      schema: kubernetesAuditLogMetadataSchema,
      createDecoder: (fileBytes) =>
        createKubernetesAuditLogDecoder(fileBytes, lineBytes),
    });
  }
}
