import { expect, it } from "vitest";
import { Readable } from "node:stream";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
} from "../../resources/ArtifactReader.js";
import type { ArtifactOccurrence } from "../../domain/artifactGraph.js";
import { scanReader } from "./scanReader.js";
import type { ArtifactInventoryBoundEntry } from "./types.js";

it.each(["entries", "declared bytes", "unknown bytes", "understated bytes"])(
  "bounds inventory acquisition by %s and retains completed members",
  async (scenario) => {
    let opened = 0;
    let chunks = 0;
    let returned = false;
    const reader: ArtifactReader = {
      format: "asar",
      async *entries() {
        try {
          yield entry;
          yield {
            ...entry,
            path: "large",
            declaredSize:
              scenario === "unknown bytes"
                ? null
                : scenario === "declared bytes"
                  ? 10
                  : 1,
          };
          throw new Error("traversal must stop before the next entry");
        } finally {
          returned = true;
        }
      },
      async open(member) {
        opened += 1;
        if (member.path === "member") return Readable.from([Buffer.from("x")]);
        return Readable.from(
          (async function* () {
            for (let index = 0; index < 100; index += 1) {
              chunks += 1;
              yield Buffer.alloc(2);
            }
          })(),
          { highWaterMark: 1 },
        );
      },
      provenance: () => [],
      async close() {},
    };
    const boundEntries = new Map<
      ArtifactOccurrence,
      ArtifactInventoryBoundEntry
    >();
    const result = await scanReader(
      reader,
      [reader],
      undefined,
      "fail",
      undefined,
      {
        maximumEntries: scenario === "entries" ? 1 : 10,
        maximumBytes: 2,
      },
      { kind: "members", boundEntries },
    );
    expect(result.occurrences).toHaveLength(1);
    expect(boundEntries).toEqual(
      new Map([[result.occurrences[0]!, { reader, entry }]]),
    );
    expect(result.occurrences[0]?.hash_status).toBe("verified");
    expect(result.traversal.status).toBe("unknown");
    expect(opened).toBe(
      scenario === "entries" || scenario === "declared bytes" ? 1 : 2,
    );
    expect(chunks).toBeLessThanOrEqual(2);
    expect(returned).toBe(true);
  },
);

const entry: ArtifactEntry = {
  path: "member",
  kind: "file",
  declaredSize: 1,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: null,
  declaredIntegrity: null,
  unpacked: true,
  limitations: [],
  adapterKey: "member",
};
const readerFailingWith = (
  failure: ArtifactReaderFailure,
  limitations: readonly string[] = entry.limitations,
): ArtifactReader => ({
  format: "asar",
  async *entries(_signal, options) {
    yield { ...entry, limitations };
    options?.onCoverage?.({ status: "complete", limitations: [] });
  },
  async open() {
    throw failure;
  },
  provenance: () => [],
  async close() {},
});

it("retains only producer-declared unavailable content as an unknown inventory fact", async () => {
  const failure = new ArtifactEntryContentUnavailable(
    "content unavailable",
    "Producer content is unsupported.",
    {
      traversal: {
        status: "unknown",
        limitations: ["Producer content is unsupported."],
      },
    },
  );
  const reader = readerFailingWith(failure);
  const result = await scanReader(reader, [reader]);
  expect(result.traversal).toMatchObject({
    status: "unknown",
    limitations: [failure.limitation],
  });
  expect(result.occurrences).toMatchObject([
    {
      logical_path: "member",
      artifact_id: null,
      hash_status: "unavailable",
      limitations: [failure.limitation],
    },
  ]);
});

it.for([
  ["name", "size"],
  ["read", "name", "size"],
  ["name", "read", "size"],
  ["name", "size", "read"],
])(
  "binds the read failure without reordering member notes in case %#",
  async (notes) => {
    const failure = new ArtifactEntryContentUnavailable(
      "content unavailable",
      "read",
    );
    const reader = readerFailingWith(failure, notes);
    const readFailures = new Map<ArtifactOccurrence, string>();
    const result = await scanReader(
      reader,
      [reader],
      undefined,
      "fail",
      undefined,
      undefined,
      { kind: "extraction", readFailures },
    );
    expect(result.occurrences.map(({ limitations }) => limitations)).toEqual([
      [...new Set([...notes, "read"])],
    ]);
    expect(readFailures).toEqual(new Map([[result.occurrences[0]!, "read"]]));
  },
);

it("keeps known member enumeration complete when only its content is unavailable", async () => {
  const reader = readerFailingWith(
    new ArtifactEntryContentUnavailable(
      "missing companion",
      "Content bytes are unavailable.",
    ),
  );
  const result = await scanReader(reader, [reader]);
  expect(result.traversal.status).toBe("complete");
  expect(result.occurrences).toMatchObject([
    { logical_path: "member", hash_status: "unavailable", artifact_id: null },
  ]);
});

it("reports unknown coverage naming a reader that never declared its coverage", async () => {
  const reader: ArtifactReader = {
    format: "asar",
    async *entries() {
      yield entry;
    },
    open: async () => Readable.from([Buffer.from("x")]),
    provenance: () => [],
    async close() {},
  };
  const result = await scanReader(reader, [reader]);
  expect(result.occurrences).toMatchObject([
    { logical_path: "member", hash_status: "verified" },
  ]);
  expect(result.traversal).toEqual({
    status: "unknown",
    limitations: [
      "The asar reader ended its traversal without declaring coverage; members it did not list are unknown.",
    ],
  });
});

it.each(["closed reader", "content failure with incomplete cleanup"])(
  "propagates a %s rather than treating it as a missing unpacked companion",
  async (kind) => {
    const failure =
      kind === "closed reader"
        ? new ArtifactReaderFailure("unavailable", "reader closed")
        : ArtifactReaderFailure.withCleanup(
            new ArtifactEntryContentUnavailable(
              "content unavailable",
              "Unsupported.",
            ),
            ArtifactReaderFailure.cleanupObservation(
              new Error("close denied"),
              "descriptor",
            ),
          );
    const reader = readerFailingWith(failure);
    await expect(scanReader(reader, [reader])).rejects.toBe(failure);
  },
);
