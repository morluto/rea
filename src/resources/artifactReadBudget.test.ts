import { expect, it } from "vitest";
import { maxFileBytesReadBudget } from "../domain/artifactReadBudget.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  artifactReadBudgetConstraint,
  budgetArtifactReads,
} from "./artifactReadBudget.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";

it("counts the parsed prefix and positional reads, not the file size", async () => {
  const underlyingReads: { offset: number; length: number }[] = [];
  const handle = {
    sha256: "a".repeat(64),
    size: 1 << 20,
    prefix: Buffer.alloc(4096),
    readRange: async (offset: number, length: number) => {
      underlyingReads.push({ offset, length });
      return Buffer.alloc(length);
    },
  };

  expect(() =>
    budgetArtifactReads(handle, maxFileBytesReadBudget(4095, 1 << 29)),
  ).toThrow(ArtifactReaderFailure);
  const budgeted = budgetArtifactReads(
    handle,
    maxFileBytesReadBudget(4196, 1 << 29),
  );
  await expect(budgeted.readRange(0, 60)).resolves.toHaveLength(60);
  await expect(budgeted.readRange(500_000, 40)).resolves.toHaveLength(40);
  const refusal = await budgeted.readRange(0, 1).catch((cause) => cause);
  expect(underlyingReads).toEqual([
    { offset: 0, length: 60 },
    { offset: 500_000, length: 40 },
  ]);
  expect(refusal).toBeInstanceOf(ArtifactReaderFailure);
  expect(refusal).toMatchObject({ reason: "limit", boundary: "capacity" });
  const error = artifactReadBudgetConstraint("inspect_pe_imports", refusal, {
    max_file_bytes: 4196,
  });
  expect(error).toMatchObject({
    resource: "capacity",
    retryable: false,
    reportedLimits: { max_file_bytes: 4196, required_read_bytes: 4197 },
  });
  const details = projectAnalysisError(error!).details;
  expect(details).toMatchObject({
    limit: {
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 4196,
      minimum: 64,
      maximum: 1 << 29,
      default_value: 67108864,
      applies_at: "next_call",
    },
  });
  expect(details).not.toHaveProperty("limit.required_value");
});

it("leaves other reader limits to their own projection", () => {
  expect(
    artifactReadBudgetConstraint(
      "inspect_pe_imports",
      new ArtifactReaderFailure("limit", "other", { boundary: "capacity" }),
      { max_file_bytes: 100 },
    ),
  ).toBeUndefined();
});

it("admits a buffered read against the allowance without reading or charging it", async () => {
  const reads: number[] = [];
  const handle = {
    sha256: "a".repeat(64),
    size: 1 << 20,
    prefix: Buffer.alloc(4096),
    readRange: async (_offset: number, length: number) => {
      reads.push(length);
      return Buffer.alloc(length);
    },
  };
  const budgeted = budgetArtifactReads(
    handle,
    maxFileBytesReadBudget(4196, 1 << 29),
  );
  expect(() => budgeted.admit?.(101)).toThrow(ArtifactReaderFailure);
  expect(() => budgeted.admit?.(100)).not.toThrow();
  expect(reads).toEqual([]);
  await expect(budgeted.readRange(0, 100)).resolves.toHaveLength(100);
  expect(reads).toEqual([100]);
});
