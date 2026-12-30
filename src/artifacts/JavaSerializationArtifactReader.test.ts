import { expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  javaStream,
  javaString,
  JDK_LINKED_HASH_MAP_STREAM,
} from "../domain/java/javaSerialization.fixture.js";
import { JavaSerializationArtifactReader } from "./JavaSerializationArtifactReader.js";

const readerFor = async (bytes: Buffer, maxBytes?: number) =>
  new JavaSerializationArtifactReader(
    await createTestTempFile("rea-java-ser-", "data.ser", bytes),
    undefined,
    maxBytes,
  );

it("reports a stream as root facts without members", async () => {
  const reader = await readerFor(JDK_LINKED_HASH_MAP_STREAM);
  try {
    const coverage: unknown[] = [];
    for await (const _entry of reader.entries(undefined, {
      onCoverage: (observed) => coverage.push(observed),
    }))
      throw new Error("Expected no members");
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(reader.formatMetadata()).toMatchObject({
      kind: "java-serialization",
      file_size: JDK_LINKED_HASH_MAP_STREAM.length,
    });
  } finally {
    await reader.close();
  }
});

it("keeps coverage unknown when bytes follow the stream", async () => {
  const bytes = javaStream(javaString("a"), Buffer.from("JUNK"));
  const { coverage } = await readArtifactEntries(await readerFor(bytes));
  expect(coverage).toMatchObject([{ status: "unknown" }]);
});

it("refuses a stream above its byte ceiling or cut short", async () => {
  const bytes = javaStream(javaString("abc"));
  await expect(
    readArtifactEntries(await readerFor(bytes, bytes.length - 1)),
  ).rejects.toMatchObject({ reason: "limit" });
  await expect(
    readArtifactEntries(await readerFor(bytes.subarray(0, -1))),
  ).rejects.toMatchObject({ parseFailure: { kind: "truncated" } });
});

it("reaches the registered inventory workflow", async () => {
  const path = await createTestTempFile(
    "rea-java-ser-",
    "data.ser",
    JDK_LINKED_HASH_MAP_STREAM,
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.map((row) => [
      row.logical_path,
      row.format_metadata?.kind,
    ]),
  ).toEqual([[".", "java-serialization"]]);
});
