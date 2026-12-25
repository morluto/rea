import type { ApkSignatureBudgetValues } from "../../domain/apkSignature/apkSignatureQuery.js";
import type {
  AnalysisExecution,
  ExecutionOptions,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { EvidenceSubjectTarget } from "../../domain/evidence.js";
import type { Result } from "../../domain/result.js";

export type ApkSignatureExecution = Omit<AnalysisExecution, "subject"> & {
  readonly subject: EvidenceSubjectTarget & {
    readonly format: "file" | "apk" | "zip";
  };
};

export type ApkSignatureInspectInput = {
  readonly path: string;
} & Partial<ApkSignatureBudgetValues>;

export interface ApkSignaturePort {
  close(): Promise<void>;
  inspect(
    input: ApkSignatureInspectInput,
    options?: ExecutionOptions,
  ): Promise<Result<ApkSignatureExecution, AnalysisError>>;
}
