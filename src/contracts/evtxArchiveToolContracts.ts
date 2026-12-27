import {
  evtxArchiveCompleteDeliveryShape,
  evtxArchiveSummaryDeliveryShape,
} from "../domain/analysisView/evtxArchiveView.js";
import { evtxArchiveSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/evtxArchiveSummarySchema.js";
import { evtxArchiveSchema } from "../domain/evtxArchive/evtxArchive.js";
import { inspectEvtxArchiveInputSchema } from "../domain/evtxArchive/evtxArchiveQuery.js";
import { presentRootDiscriminator } from "../domain/schemaAnnotations.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import { evidenceEffects, toolContractMetadata } from "./toolEffects.js";
import type { ToolContract } from "./toolContractTypes.js";
import { z } from "zod";

export const inspectEvtxArchiveRequestSchema = presentRootDiscriminator(
  z.discriminatedUnion("detail", [
    inspectEvtxArchiveInputSchema.extend(evtxArchiveCompleteDeliveryShape),
    inspectEvtxArchiveInputSchema.extend(evtxArchiveSummaryDeliveryShape),
  ]),
  "detail",
);

export const EVTX_ARCHIVE_TOOL_CONTRACTS = [
  {
    name: "inspect_evtx_archive",
    cli: true,
    ...toolContractMetadata("inspect_evtx_archive", evidenceEffects),
    kind: "application",
    description:
      "Inventory the records of one local Windows Event Log (.evtx) file offline. File and chunk headers, chunk numbers, record numbers, record-header timestamps and declared record sizes are reported in file order. File header, chunk header and chunk record-data checksums are evaluated when enabled and their covered bytes are available. Mismatches are reported while readable records remain listed. A dirty file header, or header chunk numbers or next record identifier that contradict the walk, are diagnostics with partial coverage; a full header is named in limitations. Embedded event XML is read for the fields each document states: channel, provider name and GUID, event ID, level, task, opcode, keywords, the event's own time, computer, record ID, correlation IDs, process and thread IDs, the `Security/@UserID` account, the `EventData` name/value pairs and the `UserData` element name. A field the document omits stays null and `xml_problem` names why a document could not be read, with `binary-xml` naming a BinXML token stream that is unsupported rather than damaged text and `node-limit` carrying the 8,192-node ceiling and measured count in `xml_node_limit`; nothing is inferred from the record header. Numeric fields keep the document's text because providers have emitted non-decimal text there. Event templates are not resolved and binary payloads are not decoded. Truncated and undecodable records remain explicit diagnostics, and a short or wrapped chunk does not discard the events it produced. Omitted detail uses the agent result budget: returns the full inventory inline when it fits and a summary for larger results when the delivery mode supports it. Detail complete requests the full inventory inline. Detail summary retains it and returns header and coverage counts through inspect_analysis_view. Nothing outside the selected file is read: no live Event Log service is contacted and no event-provided content is executed. The file allowance is 64 MiB. Every record is walked and counted in page.total; at most max_records (20000) are listed per call, starting at offset. Repeat with offset set to page.next_offset for the next records, or to the larger of 0 and page.total minus max_records for the file tail. File order is oldest first only in a log that has not wrapped; in a wrapped log, chunks[] record identifiers and event counts locate the newest records.",
    inputSchema: inspectEvtxArchiveRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      evtxArchiveSchema,
      evtxArchiveSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Read a supplied event log without a Windows host",
        input: { path: "/artifacts/Security.evtx" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
