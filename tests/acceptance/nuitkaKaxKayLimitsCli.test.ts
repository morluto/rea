import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  kayGlobalPayload,
  kaxPayload,
  peRdataCarrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const digest = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const inspect = async (
  cli: TestCli,
  path: string,
  artifactLimits?: unknown,
) => {
  const arguments_ = ["inspect-artifact", path, "--json"];
  if (artifactLimits !== undefined)
    arguments_.push("--artifact-limits", JSON.stringify(artifactLimits));
  return cli.run({ arguments: arguments_ });
};

const readInspection = (value: unknown) => {
  const evidence = parseEvidence(value);
  const result = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  const source = result.substeps.find(
    (step) => step.operation === "inventory_artifact",
  )?.evidence;
  if (source === undefined) throw new Error("Missing inventory Evidence");
  return {
    source,
    inventory: artifactInventoryResultSchema.parse(source.normalized_result),
  };
};

/** POSIX KAX carrier with two members inside a PE `.rdata` section. */
const kaxCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [
        { name: "first.bin", flags: 1, content: Buffer.from("one") },
        { name: "dir/second.bin", flags: 0, content: Buffer.from("two") },
      ],
    }),
  ).bytes;

/** POSIX KAY global-frame carrier (single zstd stream). */
const kayGlobalCarrier = (): Buffer =>
  peRdataCarrier(
    kayGlobalPayload({
      dialect: "posix",
      members: [
        { name: "first.bin", flags: 1, content: Buffer.from("one") },
        { name: "second.bin", flags: 0, content: Buffer.from("two") },
      ],
    }),
  ).bytes;

cliTest(
  "rejects lowered nuitka member_count with a structured reader_limit and recovers when raised",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kay-limits-count-");
    const path = join(root, "app");
    const bytes = kaxCarrier();
    await writeFile(path, bytes);

    const baseline = await inspect(cli, path);
    expect(baseline.exitCode, baseline.stderr).toBe(0);
    const baselineParsed = readInspection(baseline.json);
    expect(baselineParsed.inventory.manifest.root_format).toBe("nuitka");

    const refused = await inspect(cli, path, { nuitka: { member_count: 1 } });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: {
          parameter: "artifact_limits.nuitka.member_count",
          effective_value: 1,
          unit: "count",
          minimum: 1,
          required_value: 2,
          applies_at: "next_operation",
          agent_editable: true,
          can_increase: true,
          update_mode: "parameter",
          pending_restart: false,
        },
      },
    });

    const recovered = await inspect(cli, path, { nuitka: { member_count: 2 } });
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(readInspection(recovered.json).inventory.manifest.root_format).toBe(
      "nuitka",
    );
  },
);

cliTest(
  "rejects a declared payload beyond the lowered nuitka payload_bytes",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-nuitka-kay-limits-payload-",
    );
    const path = join(root, "app");
    const bytes = kaxCarrier();
    await writeFile(path, bytes);

    const baseline = await inspect(cli, path);
    expect(baseline.exitCode, baseline.stderr).toBe(0);
    expect(readInspection(baseline.json).inventory.manifest.root_format).toBe(
      "nuitka",
    );

    const refused = await inspect(cli, path, { nuitka: { payload_bytes: 16 } });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reader_limit: {
          parameter: "artifact_limits.nuitka.payload_bytes",
          effective_value: 16,
          unit: "bytes",
          can_increase: true,
          update_mode: "parameter",
          pending_restart: false,
        },
      },
    });
    const required = (
      refused.json as { details: { reader_limit: { required_value: number } } }
    ).details.reader_limit.required_value;
    expect(required).toBeGreaterThan(16);
  },
);

cliTest(
  "rejects members beyond the lowered nuitka member_bytes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kay-limits-member-");
    const path = join(root, "app");
    await writeFile(path, kaxCarrier());

    const refused = await inspect(cli, path, { nuitka: { member_bytes: 2 } });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reader_limit: {
          parameter: "artifact_limits.nuitka.member_bytes",
          effective_value: 2,
          unit: "bytes",
          required_value: 3,
          can_increase: true,
          update_mode: "parameter",
          pending_restart: false,
        },
      },
    });
  },
);

cliTest(
  "charges recognition and load decompression to nuitka expanded_bytes",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-nuitka-kay-limits-expanded-",
    );
    const path = join(root, "app");
    await writeFile(path, kayGlobalCarrier());

    const baseline = await inspect(cli, path);
    expect(baseline.exitCode, baseline.stderr).toBe(0);
    const recognized = readInspection(baseline.json).inventory.occurrences.find(
      (occurrence) => occurrence.artifact_format === "nuitka",
    );
    expect(recognized).toBeDefined();

    // A tiny global-frame budget must fail with the effective field name,
    // not a generic capacity error.
    const refused = await inspect(cli, path, {
      nuitka: { expanded_bytes: 1 },
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reader_limit: {
          parameter: "artifact_limits.nuitka.expanded_bytes",
          effective_value: 1,
          unit: "bytes",
          can_increase: true,
          update_mode: "parameter",
          pending_restart: false,
        },
      },
    });
  },
);

cliTest(
  "reports limited recognition when the metadata read budget stops the PE section scan",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kay-limited-");
    const path = join(root, "app");
    const bytes = kaxCarrier();
    await writeFile(path, bytes);

    const result = await inspect(cli, path, {
      nuitka: { metadata_read_bytes: 64 },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const parsed = readInspection(result.json);
    expect(parsed.inventory.manifest.root_format).not.toBe("nuitka");
    expect(
      parsed.inventory.occurrences.flatMap(
        (occurrence) => occurrence.limitations,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Nuitka structure recognition remains unknown"),
      ]),
    );
    // The artifact itself stays unchanged.
    expect(digest(bytes)).toBe(digest(bytes));
  },
);
