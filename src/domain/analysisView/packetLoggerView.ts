import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { packetLoggerSchema } from "../packetLogger/packetLogger.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createReportStepsReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  completeDelivery,
  ownedView,
  summaryDelivery,
  summaryViewSchema,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

const SUMMARY_CONNECTIONS = 20;
const SUMMARY_ATT_ROUTES = 30;
const SUMMARY_ADVERTISERS = 20;
const SUMMARY_DIAGNOSTICS = 5;
const ENTRIES_PER_CHECKPOINT = 64;

export const packetLoggerCompleteDeliveryShape = completeDelivery();
export const packetLoggerSummaryDeliveryShape =
  summaryDelivery(summaryViewSchema);

export const packetLoggerSummarySchema = packetLoggerSchema.pick({
  artifact: true,
  byte_order: true,
  time_range: true,
  packet_type_counts: true,
  connections: true,
  att_handle_activity: true,
  advertised_devices: true,
  page: true,
  summary: true,
  source_coverage: true,
});

const {
  packet_type_counts,
  connections,
  discovered_services,
  discovered_characteristics,
  discovered_descriptors,
  att_handle_activity,
  advertised_devices,
  records,
  diagnostics,
  limitations,
} = packetLoggerSchema.shape;
const unparsed = z.unknown().optional();
const header = packetLoggerSchema.extend({
  packet_type_counts: unparsed,
  connections: unparsed,
  discovered_services: unparsed,
  discovered_characteristics: unparsed,
  discovered_descriptors: unparsed,
  att_handle_activity: unparsed,
  advertised_devices: unparsed,
  records: unparsed,
  diagnostics: unparsed,
  limitations: unparsed,
});

type Issues = z.core.$ZodIssue[];
type Validation = { issues: Issues; visited: number };
type CollectionPreview<Value> = { items: Value[]; omitted: number };

const appendIssues = (
  issues: Issues,
  error: z.ZodError,
  path: readonly PropertyKey[],
): void => {
  for (const issue of error.issues)
    issues.push({ ...issue, path: [...path, ...issue.path] });
};

function* readCollectionPreview<Value>(
  schema: z.ZodArray<z.ZodType<Value>>,
  source: unknown,
  path: readonly PropertyKey[],
  validation: Validation,
  limit = 0,
): Generator<void, CollectionPreview<Value>> {
  const { issues } = validation;
  if (!Array.isArray(source)) {
    const result = schema.safeParse(source);
    if (!result.success) appendIssues(issues, result.error, path);
    return { items: [], omitted: 0 };
  }
  const values: readonly unknown[] = source;
  const items: Value[] = [];
  for (const [index, value] of values.entries()) {
    if (
      validation.visited > 0 &&
      validation.visited % ENTRIES_PER_CHECKPOINT === 0
    )
      yield;
    validation.visited++;
    const parsed = schema.element.safeParse(value);
    if (!parsed.success) appendIssues(issues, parsed.error, [...path, index]);
    else if (index < limit) items.push(parsed.data);
  }
  return { items, omitted: Math.max(0, values.length - limit) };
}

const readPacketLoggerSummary = createReportStepsReader<{
  summary: z.output<typeof packetLoggerSummarySchema>;
  connectionOmissions: number;
  attRouteOmissions: number;
  advertiserOmissions: number;
  diagnostics: CollectionPreview<z.output<typeof diagnostics.element>>;
  limitations: string[];
}>(function* (source) {
  const parsed = header.safeParse(source);
  const issues: Issues = parsed.success ? [] : [...parsed.error.issues];
  if (!isRecord(source))
    return { success: false, error: new z.ZodError(issues) };
  const validation = { issues, visited: 0 };
  const packetTypePreview = yield* readCollectionPreview(
    packet_type_counts,
    source.packet_type_counts,
    ["packet_type_counts"],
    validation,
    Number.POSITIVE_INFINITY,
  );
  const connectionPreview = yield* readCollectionPreview(
    connections,
    source.connections,
    ["connections"],
    validation,
    SUMMARY_CONNECTIONS,
  );
  yield* readCollectionPreview(
    discovered_services,
    source.discovered_services,
    ["discovered_services"],
    validation,
  );
  yield* readCollectionPreview(
    discovered_characteristics,
    source.discovered_characteristics,
    ["discovered_characteristics"],
    validation,
  );
  yield* readCollectionPreview(
    discovered_descriptors,
    source.discovered_descriptors,
    ["discovered_descriptors"],
    validation,
  );
  const attRoutePreview = yield* readCollectionPreview(
    att_handle_activity,
    source.att_handle_activity,
    ["att_handle_activity"],
    validation,
    SUMMARY_ATT_ROUTES,
  );
  const advertiserPreview = yield* readCollectionPreview(
    advertised_devices,
    source.advertised_devices,
    ["advertised_devices"],
    validation,
    SUMMARY_ADVERTISERS,
  );
  yield* readCollectionPreview(
    records,
    source.records,
    ["records"],
    validation,
  );
  const diagnosticPreview = yield* readCollectionPreview(
    diagnostics,
    source.diagnostics,
    ["diagnostics"],
    validation,
    SUMMARY_DIAGNOSTICS,
  );
  const messages = yield* readCollectionPreview(
    limitations,
    source.limitations,
    ["limitations"],
    validation,
    Number.POSITIVE_INFINITY,
  );
  if (!parsed.success || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, byte_order, time_range, page, summary, source_coverage } =
    parsed.data;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        byte_order,
        time_range,
        packet_type_counts: packetTypePreview.items,
        connections: connectionPreview.items,
        att_handle_activity: attRoutePreview.items,
        advertised_devices: advertiserPreview.items,
        page,
        summary,
        source_coverage,
      },
      connectionOmissions: connectionPreview.omitted,
      attRouteOmissions: attRoutePreview.omitted,
      advertiserOmissions: advertiserPreview.omitted,
      diagnostics: diagnosticPreview,
      limitations: messages.items,
    },
  };
});

function* projectPacketLoggerViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "PacketLogger Evidence supports the summary view; retrieve the parent Evidence for the complete capture inventory.",
    );
  const report = yield* readPacketLoggerSummary(parent);
  if (!report.ok) return report;
  const {
    summary,
    connectionOmissions,
    attRouteOmissions,
    advertiserOmissions,
    diagnostics,
    limitations,
  } = report.value;
  return ok({
    ...viewParentIdentity(parent, "inspect_packetlogger"),
    ...artifactSummaryViewFields(view, summary),
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
    unknowns: [
      summary.source_coverage.att_payloads === "not-extracted"
        ? "ATT value bytes were not extracted inline and encrypted traffic is not decrypted."
        : "Encrypted traffic is not decrypted.",
      ...diagnostics.items.map(({ code, message }) => `${code}: ${message}`),
      ...(diagnostics.omitted === 0
        ? []
        : [
            `${diagnostics.omitted} more diagnostics are in the parent Evidence.`,
          ]),
      ...(connectionOmissions === 0
        ? []
        : [
            `${connectionOmissions} more connections are in the parent Evidence.`,
          ]),
      ...(attRouteOmissions === 0
        ? []
        : [
            `${attRouteOmissions} more ATT handle routes are in the parent Evidence.`,
          ]),
      ...(advertiserOmissions === 0
        ? []
        : [
            `${advertiserOmissions} more advertised devices are in the parent Evidence.`,
          ]),
    ],
  });
}

export const projectPacketLoggerView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectPacketLoggerViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectPacketLoggerViewSteps },
);
