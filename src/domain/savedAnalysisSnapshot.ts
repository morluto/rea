export type SavedAnalysisSnapshot = {
  readonly path: string;
  readonly bytes: number;
  readonly primitive_entries: number;
  readonly workflow_entries: number;
  readonly evidence_records: number;
};
