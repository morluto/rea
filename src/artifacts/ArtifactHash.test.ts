import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { expect, it } from "vitest";

import { hashReadable, hashReadableToCompletion } from "./ArtifactHash.js";
import { createArtifactClassificationProbe } from "./ArtifactClassificationProbe.js";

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
