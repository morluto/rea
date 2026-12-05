/** Public CLI acceptance for the Nuitka extraction integrity channel:
 * a member whose declared CRC32 mismatches its bytes is refused under the
 * default `fail` policy with no output residue, and published with a
 * typed `nuitka-crc32` contradiction and `observed-untrusted` limitation
 * under `record-and-continue`; matched and not-declared members keep
 * their explicit statuses.
 *
 * Synthetic carriers prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  fixtureCrc32,
  kayGlobalPayload,
  kaxPayload,
  peRdataCarrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const digest = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

/** KAX carrier whose only member declares a CRC32 that does not match its
 * stored bytes (the synthetic corruption the reader must observe). */
const corruptCrcCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [
        {
          name: "bad.bin",
          flags: 0,
          content: Buffer.from("corrupt"),
          crc32: 0xdeadbeef,
        },
      ],
    }),
  ).bytes;

const matchedCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      checksums: true,
      members: [{ name: "hello.txt", flags: 1, content: Buffer.from("hello") }],
    }),
  ).bytes;

const notDeclaredCarrier = (): Buffer =>
  peRdataCarrier(
    kayGlobalPayload({
      dialect: "posix",
      members: [{ name: "plain.bin", flags: 0, content: Buffer.from("plain") }],
    }),
  ).bytes;

const extract = async (
  cli: TestCli,
  path: string,
  output: string,
  policy?: string,
) => {
  const arguments_ = [
    "extract-artifact",
    path,
    "--output-root",
    output,
    "--json",
  ];
  if (policy !== undefined) arguments_.push("--integrity-policy", policy);
  return cli.run({ arguments: arguments_ });
};

cliTest(
  "refuses a declared-CRC mismatch under the default fail policy without output residue",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-crc-fail-");
    const path = join(root, "app");
    await writeFile(path, corruptCrcCarrier());
    const output = join(root, "out");

    const reply = await extract(cli, path, output);
    expect(reply.exitCode).toBe(1);
    const rendered = JSON.stringify(reply.json);
    expect(rendered).toContain("nuitka-crc32");
    expect(rendered).toContain("deadbeef");
    // The refused member is not published as a successful extraction.
    expect(existsSync(output)).toBe(false);
  },
);

cliTest(
  "publishes the mismatched member with an observed-untrusted nuitka-crc32 contradiction under record-and-continue",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-crc-record-");
    const path = join(root, "app");
    await writeFile(path, corruptCrcCarrier());
    const output = join(root, "out");

    const reply = await extract(cli, path, output, "record-and-continue");
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(reply.json).normalized_result,
    );
    expect(result.artifacts).toEqual([
      expect.objectContaining({
        relative_path: "bad.bin",
        bytes_written: 7,
      }),
    ]);
    expect(await readFile(join(output, "bad.bin"), "utf8")).toBe("corrupt");

    const contradiction = result.integrity_contradictions.find(
      (entry) => "algorithm" in entry && entry.algorithm === "nuitka-crc32",
    );
    expect(contradiction).toMatchObject({
      algorithm: "nuitka-crc32",
      declared_crc32: "deadbeef",
      observed_crc32: fixtureCrc32(Buffer.from("corrupt"))
        .toString(16)
        .padStart(8, "0"),
      trust: "observed-untrusted",
      logical_path: "bad.bin",
    });
    expect(contradiction?.limitations).toEqual(
      expect.arrayContaining([expect.stringContaining("observed-untrusted")]),
    );
    expect(result.nuitka?.member_checks).toEqual([
      {
        occurrence_id: expect.any(String),
        status: "mismatched",
        algorithm: "crc32",
      },
    ]);
    // The written bytes keep a sha256 so callers can re-verify the risk.
    expect(result.artifacts[0]?.sha256).toBe(digest(Buffer.from("corrupt")));
  },
);

cliTest(
  "marks a CRC-mismatched member as mismatched in the inventory under record-and-continue",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-crc-inventory-");
    const path = join(root, "app");
    await writeFile(path, corruptCrcCarrier());

    const reply = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--integrity-policy",
        "record-and-continue",
        "--json",
      ],
    });
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(reply.json).normalized_result,
    );
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps.find(
        (step) => step.operation === "inventory_artifact",
      )?.evidence.normalized_result,
    );

    // The declared CRC32 is the member's integrity claim, so the inventory
    // derives trust from the content it read: a mismatched member is never
    // published as verified, whatever the extraction policy allows later.
    const bad = inventory.occurrences.find(
      (entry) => entry.logical_path === "bad.bin",
    );
    expect(bad?.hash_status).toBe("mismatched");
    expect(inventory.integrity_contradictions).toEqual([
      expect.objectContaining({
        algorithm: "nuitka-crc32",
        declared_crc32: "deadbeef",
      }),
    ]);
  },
);

cliTest(
  "reports matched and not-declared member CRC statuses",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-crc-matched-");
    const matchedPath = join(root, "matched");
    await writeFile(matchedPath, matchedCarrier());
    const matchedReply = await extract(
      cli,
      matchedPath,
      join(root, "out-matched"),
    );
    expect(
      matchedReply.exitCode,
      matchedReply.stdout + matchedReply.stderr,
    ).toBe(0);
    const matched = artifactExtractionResultSchema.parse(
      parseEvidence(matchedReply.json).normalized_result,
    );
    expect(matched.integrity_contradictions).toEqual([]);
    expect(matched.nuitka?.member_checks).toEqual([
      {
        occurrence_id: expect.any(String),
        status: "matched",
        algorithm: "crc32",
      },
    ]);
    expect(await readFile(join(root, "out-matched", "hello.txt"), "utf8")).toBe(
      "hello",
    );

    const plainPath = join(root, "plain");
    await writeFile(plainPath, notDeclaredCarrier());
    const plain = artifactExtractionResultSchema.parse(
      parseEvidence(
        (await extract(cli, plainPath, join(root, "out-plain"))).json,
      ).normalized_result,
    );
    expect(plain.integrity_contradictions).toEqual([]);
    expect(plain.nuitka?.member_checks).toEqual([
      {
        occurrence_id: expect.any(String),
        status: "not-declared",
        algorithm: null,
      },
    ]);
  },
);
