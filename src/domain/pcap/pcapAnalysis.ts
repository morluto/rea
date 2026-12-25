import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import { digestSchema } from "../digests.js";
import { producerLimitControl } from "../producerResourceLimits.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { analysisParameterLimitSchema } from "../analysisSettingDefinitions.js";

export const pcapCaptureHostSupported = (platform: string): boolean =>
  platform === "linux" || platform === "win32";
export const PCAP_CAPTURE_UNSUPPORTED_HOST_REASON =
  "Packet summaries require an enforceable native memory bound: Linux with util-linux prlimit, or Windows with owned Job Objects. This host's capture boundary remains unsupported.";
export const PCAP_CAPTURE_HOST_REMEDIATION =
  "Run packet-capture summaries on Linux with util-linux prlimit, or on Windows with owned Job Objects.";

export const PCAP_TSHARK_DECODED_BYTES = 128 * 1024 * 1024;

export const PCAP_PRODUCER_LIMITS = {
  input_bytes: 2 * 1024 ** 3,
  output_bytes: 8 * 1024 * 1024,
} as const;

export const PCAP_PRODUCER_LIMIT_MAXIMA = {
  input_bytes: Number.MAX_SAFE_INTEGER,
  output_bytes: PCAP_TSHARK_DECODED_BYTES,
} as const;

export const pcapProducerLimit = (
  field: keyof typeof PCAP_PRODUCER_LIMITS,
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  ...producerLimitControl(
    field,
    effectiveValue,
    PCAP_PRODUCER_LIMITS[field],
    PCAP_PRODUCER_LIMIT_MAXIMA[field],
  ),
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

const pcapProducerLimitsSchema = z
  .strictObject({
    input_bytes: z
      .int()
      .positive()
      .max(PCAP_PRODUCER_LIMIT_MAXIMA.input_bytes)
      .optional(),
    output_bytes: z
      .int()
      .positive()
      .max(PCAP_PRODUCER_LIMIT_MAXIMA.output_bytes)
      .optional(),
  })
  .optional()
  .describe(
    `Per-call producer limits in bytes. input_bytes bounds the private capture copy (default ${String(PCAP_PRODUCER_LIMITS.input_bytes)}); output_bytes bounds the combined stdout and stderr of each tshark JSON pass (default ${String(PCAP_PRODUCER_LIMITS.output_bytes)}, at most ${String(PCAP_PRODUCER_LIMIT_MAXIMA.output_bytes)}, the fixed decoded-JSON allowance). Omitted fields keep defaults; changes apply on the next call without restart.`,
  );

export const pcapInputSchemas = {
  inspect_pcap_client: z.strictObject({}),
  inspect_pcap_capture: z.strictObject({
    path: absoluteLocalPathStringSchema.describe(
      "Absolute local pcap or pcapng capture file to inspect",
    ),
    producer_limits: pcapProducerLimitsSchema,
  }),
} as const;

export type PcapOperation = keyof typeof pcapInputSchemas;
export type PcapRequest = {
  [Name in PcapOperation]: {
    operation: Name;
    input: z.infer<(typeof pcapInputSchemas)[Name]>;
  };
}[PcapOperation];

export const pcapRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("inspect_pcap_client"),
    input: pcapInputSchemas.inspect_pcap_client,
  }),
  z.strictObject({
    operation: z.literal("inspect_pcap_capture"),
    input: pcapInputSchemas.inspect_pcap_capture,
  }),
]);

const client = z.strictObject({
  tshark_command: z.string().min(1),
  tshark_source: z.enum(["environment", "path"]),
  tshark_version: z.string().min(1).nullable(),
  tshark_resolved_path: localPathStringSchema.nullable(),
  tshark_sha256: digestSchema.nullable(),
  tshark_identity_status: z.enum(["verified", "unresolved"]),
  capinfos_command: z.string().min(1),
  capinfos_source: z.enum(["environment", "path"]),
  capinfos_version: z.string().min(1).nullable(),
  capinfos_resolved_path: localPathStringSchema.nullable(),
  capinfos_sha256: digestSchema.nullable(),
  capinfos_identity_status: z.enum(["verified", "unresolved"]),
});

const endpoint = z.strictObject({
  address: z.string().min(1),
  port: z.int().positive().nullable(),
  packet_count: z.int().positive(),
});

const dnsQuery = z.strictObject({
  query: z.string().min(1),
  query_labels_hex: z
    .array(z.string().regex(/^(?:[0-9a-f]{2}){1,63}$/u))
    .nullable()
    .describe(
      "Original DNS wire label bytes in order, as lowercase hex strings; the root terminator is excluded. Null means unknown wire identity; display text alone does not establish identity.",
    ),
  response_addresses: z.array(z.string().min(1)),
  response_address_count: z.int().nonnegative(),
});

const protocolCount = z.strictObject({
  protocol: z.string().min(1),
  packet_count: z.int().positive(),
});

export const pcapResultSchemas = {
  inspect_pcap_client: z.strictObject({
    client,
  }),
  inspect_pcap_capture: z.strictObject({
    client,
    target: z.strictObject({
      path: localPathStringSchema,
      bytes: z.int().nonnegative(),
      sha256: digestSchema,
    }),
    file_type: z.string().min(1).nullable(),
    encapsulation: z.string().min(1).nullable(),
    packet_count: z.int().nonnegative().nullable(),
    capture_start: z.string().nullable(),
    capture_end: z.string().nullable(),
    capture_duration_seconds: z.number().nonnegative().nullable(),
    snapshot_length: z.int().positive().nullable(),
    endpoints: z.array(endpoint),
    endpoint_count: z.int().nonnegative(),
    dns_queries: z.array(dnsQuery),
    dns_query_count: z.int().nonnegative(),
    tls_sni_values: z.array(z.string().min(1)),
    tls_sni_count: z.int().nonnegative(),
    protocol_distribution: z.array(protocolCount),
    protocol_count: z.int().nonnegative(),
    http_request_uris: z.array(z.string().min(1)),
    http_request_uri_count: z.int().nonnegative(),
    http_uri_redaction_count: z.int().nonnegative(),
    unattributed_dns_addresses: z.array(z.string().min(1)),
    unattributed_dns_address_count: z.int().nonnegative(),
    unattributed_dns_packet_count: z.int().nonnegative(),
    coverage: knownCoverageStatusSchema,
    dns_identity_limit: analysisParameterLimitSchema.optional(),
    diagnostics: z
      .strictObject({ capinfos_stderr: z.string(), tshark_stderr: z.string() })
      .optional(),
  }),
} as const;
