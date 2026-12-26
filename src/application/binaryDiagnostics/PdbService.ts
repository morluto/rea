import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  comparePdbIdentity,
  inspectPdbInputSchema,
  pdbSchema,
  type InspectPdbInput,
  type Pdb,
  type PdbPeMatch,
} from "../../domain/native/pdb.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PdbPort } from "../../ports/binaryDiagnostics/PdbPort.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";

const OPERATION = "inspect_pdb";

export class PdbService extends BinaryDiagnosticService<PdbPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectPdbInputSchema,
        outputSchema: pdbSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "PDB provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (report, identity, parameters) => {
          const pe = report.pe_match?.pe ?? null;
          return observedFileEvidence(
            report,
            identity,
            OPERATION,
            parameters,
            pe === null
              ? []
              : [{ kind: "artifact-path", path: pe.artifact.path }],
          );
        },
      },
      rawInput,
      options,
    );
  }
}

const pageAgrees = (report: Pdb, input: InspectPdbInput): boolean => {
  const { coverage, page, modules, streams } = report;
  const [rows, unselected] =
    input.view === "modules" ? [modules, streams] : [streams, modules];
  const end = input.offset + rows.length;
  return (
    page.view === input.view &&
    page.offset === input.offset &&
    page.limit === input.limit &&
    page.returned === rows.length &&
    page.total === coverage[input.view].total &&
    unselected.length === 0 &&
    rows.length ===
      Math.min(input.limit, Math.max(0, page.total - input.offset)) &&
    rows.every((row, index) => row.index === input.offset + index) &&
    page.next_offset === (end < page.total ? end : null)
  );
};

const comparisonAgrees = ({
  status,
  reason,
  differences,
  pdb,
  pe,
}: PdbPeMatch): boolean => {
  if (reason === "pe_not_read" || reason === "codeview_undecodable")
    return (
      status === "not_comparable" &&
      differences.length === 0 &&
      (reason === "pe_not_read" ? pe === null : pe?.codeview === null)
    );
  if (pe === null) return false;
  const expected = comparePdbIdentity(pdb, pe.codeview);
  return (
    status === expected.status &&
    reason === expected.reason &&
    differences.join() === expected.differences.join()
  );
};

const matchAgrees = (
  { identity, dbi, pe_match: match }: Pdb,
  input: InspectPdbInput,
): boolean => {
  if (match === null) return input.pe_path === undefined;
  return (
    input.pe_path !== undefined &&
    match.pdb.guid === identity.guid &&
    match.pdb.age === identity.age &&
    match.pdb.dbi_age === (dbi?.age ?? null) &&
    (match.pe === null || match.pe.artifact.path === input.pe_path) &&
    comparisonAgrees(match)
  );
};

const validReport = (report: Pdb, input: InspectPdbInput): boolean =>
  report.container.block_count * report.container.block_size +
    report.container.trailing_bytes ===
    report.artifact.bytes &&
  (report.dbi !== null || report.coverage.modules.total === 0) &&
  pageAgrees(report, input) &&
  matchAgrees(report, input);
