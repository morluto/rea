import {
  DEFAULT_AUDITD_LOG_READER_LIMITS,
  type AuditdLogReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { auditdLogMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import { createAuditdLogDecoder } from "../domain/linux/auditdLog.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { AuditLogArtifactReader } from "./AuditLogArtifactReader.js";

export class AuditdLogArtifactReader extends AuditLogArtifactReader<"auditd-log"> {
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: AuditdLogReaderLimits = DEFAULT_AUDITD_LOG_READER_LIMITS,
  ) {
    super("auditd-log", path, admitted, {
      label: "auditd log",
      fileBytes: limits.file_bytes,
      schema: auditdLogMetadataSchema,
      createDecoder: createAuditdLogDecoder,
    });
  }
}
