import { Budget } from "../budget.js";
import { decodeLimit } from "../parseFailure.js";
import { JAVA_SERIALIZATION_FORMAT } from "./javaSerializationProtocol.js";

export const JAVA_SERIALIZATION_HANDLE_LIMIT = "java_serialization.handles";
export const JAVA_SERIALIZATION_MEMBER_LIMIT = "java_serialization.members";
export const JAVA_SERIALIZATION_CLASS_DATA_LIMIT =
  "java_serialization.class_data";

export interface JavaSerializationLimits {
  readonly handles: number;
  readonly members: number;
  readonly classData: number;
}

const DEFAULT_LIMITS: JavaSerializationLimits = {
  handles: 1_048_576,
  members: 1_048_576,
  classData: 16_777_216,
};

export class JavaSerializationAllowances {
  readonly #handles: Budget;
  readonly #members: Budget;
  readonly #classData: Budget;

  constructor(overrides: Partial<JavaSerializationLimits>) {
    const limits = { ...DEFAULT_LIMITS, ...overrides };
    this.#handles = new Budget(limits.handles);
    this.#members = new Budget(limits.members);
    this.#classData = new Budget(limits.classData);
  }

  chargeHandle(): void {
    charge(
      this.#handles,
      1,
      JAVA_SERIALIZATION_HANDLE_LIMIT,
      "assigned handles",
    );
  }

  chargeMembers(count: number): void {
    charge(
      this.#members,
      count,
      JAVA_SERIALIZATION_MEMBER_LIMIT,
      "declared fields and proxy interfaces",
    );
  }

  chargeClassData(count: number): void {
    charge(
      this.#classData,
      count,
      JAVA_SERIALIZATION_CLASS_DATA_LIMIT,
      "class data sections",
    );
  }
}

const charge = (
  budget: Budget,
  amount: number,
  name: string,
  unit: string,
): void => {
  const { maximum } = budget;
  budget.charge(amount, () =>
    decodeLimit(
      JAVA_SERIALIZATION_FORMAT,
      `Java serialization stream has more than ${String(maximum)} ${unit}`,
      { name, maximum },
    ),
  );
};
