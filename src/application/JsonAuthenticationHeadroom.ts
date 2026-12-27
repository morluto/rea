import {
  JsonKeyEncoder,
  jsonStringCodeUnits,
} from "../domain/jsonSerialization.js";
import { getHeapStatistics } from "node:v8";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { err, ok, type Result } from "../domain/result.js";

const AUTHENTICATION_COPIES = 2;
const MAX_JSON_UTF16_EXPANSION = 6;
const STORAGE_VISITS_PER_CHECKPOINT = 4096;

export const estimateJsonArrayScalarEntry = (
  value: string | null,
  hasPrevious: boolean,
): { valueBytes: number; serializedUtf16Bytes: number } => ({
  valueBytes: 16 + (value === null ? 16 : 64 + value.length * 2),
  serializedUtf16Bytes:
    ((value === null ? 4 : jsonStringCodeUnits(value)) +
      (hasPrevious ? 1 : 0)) *
    2,
});

type StorageFrame =
  | {
      readonly kind: "array";
      readonly value: readonly unknown[];
      index: number;
    }
  | {
      readonly kind: "object";
      readonly value: Record<string, unknown>;
      readonly keys: readonly string[];
      index: number;
    };

interface StorageEstimateOptions {
  readonly maximumValueBytes?: number;
  readonly includeSerialized?: boolean;
}

interface StorageEstimate {
  valueBytes: number;
  serializedUtf16Bytes: number;
}

const completeSteps = <Value>(steps: Iterator<void, Value>): Value => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const estimateJsonStorage = (
  value: unknown,
  options: StorageEstimateOptions = {},
): StorageEstimate => completeSteps(estimateJsonStorageSteps(value, options));

function* estimateJsonStorageSteps(
  value: unknown,
  options: StorageEstimateOptions,
  checkpoint?: () => boolean,
): Generator<void, StorageEstimate> {
  const maximum = options.maximumValueBytes ?? Number.POSITIVE_INFINITY;
  const serialized = options.includeSerialized !== false;
  let valueBytes = 0;
  let serializedCharacters = 0;
  let encodedKeys: JsonKeyEncoder | undefined;
  const stack: StorageFrame[] = [];
  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      valueBytes += 64 + item.length * 2;
      if (serialized && valueBytes <= maximum)
        serializedCharacters += jsonStringCodeUnits(item);
    } else if (Array.isArray(item)) {
      valueBytes += 128 + item.length * 16;
      if (serialized) serializedCharacters += 2 + Math.max(0, item.length - 1);
      if (item.length > 0) stack.push({ kind: "array", value: item, index: 0 });
    } else if (typeof item === "object" && item !== null) {
      valueBytes += 128;
      if (serialized) serializedCharacters += 2;
      const keys = Object.keys(item);
      if (keys.length > 0)
        stack.push({
          kind: "object",
          value: item as Record<string, unknown>,
          keys,
          index: 0,
        });
    } else {
      valueBytes += 16;
      if (serialized)
        serializedCharacters +=
          typeof item === "number"
            ? String(item).length
            : item === true
              ? 4
              : item === false
                ? 5
                : 4;
    }
  };
  visit(value);
  while (stack.length > 0 && valueBytes <= maximum) {
    if (checkpoint?.()) yield;
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.value.length) {
        stack.pop();
        continue;
      }
      const item = frame.value[frame.index];
      frame.index += 1;
      visit(item);
    } else {
      if (frame.index >= frame.keys.length) {
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index]!;
      const isFirst = frame.index === 0;
      frame.index += 1;
      valueBytes += 64 + key.length * 2;
      if (serialized && valueBytes <= maximum) {
        const encoded = (encodedKeys ??= new JsonKeyEncoder()).encode(key);
        serializedCharacters +=
          (encoded?.length ?? jsonStringCodeUnits(key)) + 1 + (isFirst ? 0 : 1);
      }
      visit(frame.value[key]);
    }
  }
  return { valueBytes, serializedUtf16Bytes: serializedCharacters * 2 };
}

interface AuthenticationHeadroomOptions {
  readonly operation: string;
  readonly path: string;
  readonly description: string;
  readonly availableBytes?: number;
  readonly serializedCodeUnitLimit?: number;
  readonly additional?: StorageEstimate;
}

export const requireAuthenticationHeadroom = (
  value: unknown,
  options: AuthenticationHeadroomOptions,
): Result<void, AnalysisResourceConstraintError> =>
  completeSteps(requireAuthenticationHeadroomSteps(value, options, false));

export function* requireAuthenticationHeadroomSteps(
  value: unknown,
  options: AuthenticationHeadroomOptions,
  cooperative: boolean,
): Generator<void, Result<void, AnalysisResourceConstraintError>> {
  let visits = 0;
  const checkpoint = cooperative
    ? () => ++visits % STORAGE_VISITS_PER_CHECKPOINT === 0
    : undefined;
  const availableHeap = () =>
    options.availableBytes ?? getHeapStatistics().total_available_size;
  const initialAvailableBytes = availableHeap();
  const reservedValueBytes = options.additional?.valueBytes ?? 0;
  const reservedSerializedBytes = options.additional?.serializedUtf16Bytes ?? 0;
  const serializedByteLimit =
    (options.serializedCodeUnitLimit ?? Number.POSITIVE_INFINITY) * 2;
  const fastScanMaximum = (availableBytes: number) =>
    Math.min(
      (availableBytes / AUTHENTICATION_COPIES -
        reservedValueBytes -
        reservedSerializedBytes) /
        (1 + MAX_JSON_UTF16_EXPANSION),
      (serializedByteLimit - reservedSerializedBytes) /
        MAX_JSON_UTF16_EXPANSION,
    );
  const maximumValueBytes = fastScanMaximum(initialAvailableBytes);
  if (maximumValueBytes >= 0) {
    const fastEstimate = yield* estimateJsonStorageSteps(
      value,
      { maximumValueBytes, includeSerialized: false },
      checkpoint,
    );
    if (
      fastEstimate.valueBytes <= maximumValueBytes &&
      (!cooperative ||
        fastEstimate.valueBytes <= fastScanMaximum(availableHeap()))
    )
      return ok(undefined);
  }

  const estimate = yield* estimateJsonStorageSteps(value, {}, checkpoint);
  const valueBytes = estimate.valueBytes + reservedValueBytes;
  const serializedUtf16Bytes =
    estimate.serializedUtf16Bytes + reservedSerializedBytes;
  const serializedCodeUnits = serializedUtf16Bytes / 2;
  if (
    options.serializedCodeUnitLimit !== undefined &&
    serializedCodeUnits > options.serializedCodeUnitLimit
  )
    return err(
      new AnalysisResourceConstraintError(
        options.operation,
        "memory",
        `${options.description}: expanded JSON exceeds the single-string serialization limit.`,
        {
          input_path: options.path,
          serialized_json_code_units: serializedCodeUnits,
          maximum_serialized_json_code_units: options.serializedCodeUnitLimit,
        },
        fixedAllowanceOptions(
          "The single-string JSON serialization limit",
          "report",
          {
            limit: options.serializedCodeUnitLimit,
            unit: "code_units",
            narrowing: "Reduce the selected facts before serialization.",
          },
        ),
      ),
    );
  const requiredBytes =
    (valueBytes + serializedUtf16Bytes) * AUTHENTICATION_COPIES;
  const availableBytes = cooperative ? availableHeap() : initialAvailableBytes;
  if (requiredBytes <= availableBytes) return ok(undefined);
  return err(
    new AnalysisResourceConstraintError(
      options.operation,
      "memory",
      options.description,
      {
        input_path: options.path,
        projected_value_bytes: valueBytes,
        serialized_json_utf16_bytes: serializedUtf16Bytes,
        authentication_bytes: requiredBytes,
        available_heap_bytes: availableBytes,
      },
      {
        measuredExhaustion: true,
        remediationAction:
          "Insufficient heap headroom in the REA process. Free memory in the REA process or restart REA and retry. For a Node.js launch, increase --max-old-space-size=<MiB> on the Node command. If the command does not set a heap flag, you can set it through NODE_OPTIONS.",
      },
    ),
  );
}
