import { BOUNDED_PRODUCER_LIMITS } from "../domain/producerResourceLimits.js";

export const FIRMWARE_LIMITS = {
  inputBytes: 128 * 1024 * 1024,
  reportBytes: 8 * 1024 * 1024,
  diagnosticBytes: 8 * 1024 * 1024,
  addressSpaceBytes: BOUNDED_PRODUCER_LIMITS.address_space_bytes,
  cpuSeconds: 120,
} as const;

const EXTRACTION_REPORT_BYTES_PER_FILE = 2 * 1024;

export const extractionReportBytes = (maxOutputFiles: number): number =>
  FIRMWARE_LIMITS.reportBytes +
  maxOutputFiles * EXTRACTION_REPORT_BYTES_PER_FILE;
