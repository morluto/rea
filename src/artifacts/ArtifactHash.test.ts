import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { expect, it } from "vitest";

import { javaClassFileWithSize } from "../../tests/fixtures/javaClassFile.js";
import { MAX_JVM_CLASS_IDENTITY_BYTES } from "../domain/java/jvmClassFile.js";
import { hashReadable, hashReadableToCompletion } from "./ArtifactHash.js";
import {
  ARTIFACT_CLASSIFICATION_PREFIX_BYTES,
  createArtifactClassificationProbe,
} from "./ArtifactClassificationProbe.js";

it.each([
  {
    format: "maven-pom",
    bytes: Buffer.from(
      "\uFEFF<project><artifactId>例</artifactId></project>",
      "utf16le",
    ),
  },
  {
    format: "openapi-json",
    bytes: Buffer.from(' \n{"title":"例","open\\u0061pi":"3.1.0"}'),
  },
])(
  "classifies $format across split encodings and refuses partial input",
  async ({ format, bytes }) => {
    const pieces = Array.from(bytes, (byte) => Buffer.from([byte]));
    const complete = await hashReadable(Readable.from(pieces));
    expect(complete.documentFormat).toBe(format);
    const prefix = createArtifactClassificationProbe();
    prefix.write(bytes);
    expect(prefix.finish(bytes.length + 1).documentFormat).toBeNull();
  },
);

it("uses the complete member at the JVM identity limit without exposing the class body as a prefix", async () => {
  const bytes = javaClassFileWithSize(MAX_JVM_CLASS_IDENTITY_BYTES);
  const chunks = [bytes.subarray(0, 3), bytes.subarray(3)];
  const exact = await hashReadable(Readable.from(chunks));
  expect(exact.bytes).toBe(MAX_JVM_CLASS_IDENTITY_BYTES);
  expect(exact.prefix).toHaveLength(ARTIFACT_CLASSIFICATION_PREFIX_BYTES);
  expect(exact.fatHeader).toMatchObject({
    state: "not-fat",
    jvmClass: { kind: "jvm-class", internal_name: "Hello" },
  });

  const tail = Buffer.from([1]);
  const over = await hashReadable(Readable.from([...chunks, tail]));
  expect(over.bytes).toBe(exact.bytes + 1);
  expect(over.prefix).toEqual(exact.prefix);
  expect(over.fatHeader).not.toHaveProperty("jvmClass");
  const digest = createHash("sha256");
  for (const chunk of chunks) digest.update(chunk);
  expect(over.sha256).toBe(digest.update(tail).digest("hex"));
});

it("hashes a completed empty stream and returns the normal detached classification", async () => {
  const chunks = [Buffer.alloc(0), Buffer.alloc(0)];
  const observed: Buffer[] = [];
  const policy = { maximumBytes: 1, source: "runtime" } as const;
  const first = await hashReadableToCompletion(
    Readable.from(chunks),
    undefined,
    "md5",
    policy,
    (chunk) => observed.push(chunk),
  );
  const second = await hashReadableToCompletion(Readable.from([]));
  const classification = createArtifactClassificationProbe(policy).finish(0);
  expect(first).toEqual({
    ...classification,
    sha256: createHash("sha256").digest("hex"),
    md5: createHash("md5").digest("hex"),
    bytes: 0,
  });
  expect(observed).toEqual(chunks);
  expect(first.asarHeader).not.toBe(second.asarHeader);
  expect(first.fatHeader).not.toBe(second.fatHeader);
});

it.for([
  { description: "empty", chunks: [] },
  { description: "nonempty", chunks: [Buffer.from("complete bytes")] },
])(
  "preserves cancellation at $description stream completion",
  async ({ chunks }) => {
    const controller = new AbortController();
    const reason = { stage: "source-eof" };
    const source = Readable.from(
      (async function* () {
        yield* chunks;
        controller.abort(reason);
      })(),
    );

    await expect(hashReadable(source, controller.signal)).rejects.toMatchObject(
      {
        reason: "cancelled",
        cause: reason,
      },
    );
  },
);
