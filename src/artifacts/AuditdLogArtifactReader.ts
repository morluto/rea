import { auditdLogMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import {
  AUDITD_LOG_MAX_FILE_BYTES,
  createAuditdLogDecoder,
} from "../domain/linux/auditdLog.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactFixedLimitFailure } from "../resources/index.js";
import { AuditLogArtifactReader } from "./AuditLogArtifactReader.js";

export class AuditdLogArtifactReader extends AuditLogArtifactReader<"auditd-log"> {
  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super("auditd-log", path, admitted, {
      label: "auditd log",
      fileSizeFailure: (message, boundary) =>
        artifactFixedLimitFailure(
          {
            name: "The auditd log file-size ceiling",
            kind: "input",
            limit: AUDITD_LOG_MAX_FILE_BYTES,
            unit: "bytes",
          },
          message,
          boundary,
        ),
      schema: auditdLogMetadataSchema,
      createDecoder: createAuditdLogDecoder,
    });
  }
}
