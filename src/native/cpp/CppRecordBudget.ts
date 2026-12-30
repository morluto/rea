import { BinaryResourceFailure } from "../../domain/binaryContainer.js";
import { Budget } from "../../domain/budget.js";

export const CPP_RECORD_LIMIT = "records";

export type AdmitCppRecords = (records?: number) => void;

export const cppRecordBudget = (maximum: number): AdmitCppRecords => {
  const budget = new Budget(maximum);
  return (records = 1) =>
    budget.charge(
      records,
      () =>
        new BinaryResourceFailure(
          "structure",
          maximum,
          `The image has more class, base, vftable and virtual function records than the max_records allowance (${String(maximum)})`,
          CPP_RECORD_LIMIT,
        ),
    );
};
