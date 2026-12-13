import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { environmentBuildReportSchema } from "../../../src/domain/environmentBundleExport.js";
import {
  timedCaptureEvidence,
  type TimedCaptureRow,
} from "../../fixtures/analysisView.js";
import {
  BOOK_NOT_FOUND,
  BOOK_ROWS,
  FIRST_BOOK,
  book,
  bookClock,
} from "../../fixtures/environmentStateWrites.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const fourth = book(4, "Fourth", bookClock(0));
const fifth = book(5, "Fifth", bookClock(13));
const list: TimedCaptureRow = ["GET", "/api/books", [fourth]];
const empty: TimedCaptureRow = ["GET", "/api/books", []];
const remove: TimedCaptureRow = ["DELETE", "/api/books/4", "", 204];

const fixture = async () => {
  const root = await createTestTempDirectory("rea-environment-seeds-");
  const save = async (name: string, rows: readonly TimedCaptureRow[]) => {
    const path = join(root, name + ".json");
    const capture = timedCaptureEvidence(rows);
    await writeFile(path, JSON.stringify(capture));
    return { path, id: capture.evidence_id };
  };
  const primary = await save("primary", BOOK_ROWS);
  return { root, save, primary: primary.path, output: join(root, "bundle") };
};

cliTest(
  "builds two independent starts, checks writes and resets each held-out probe to the selected start",
  async ({ cli }) => {
    const { root, save, primary, output } = await fixture();
    const none = await save("empty", [empty]);
    const other = await save("one=book", [
      list,
      ["POST", "/api/books", fifth, 201, { name: "Fifth" }],
      remove,
      ["GET", "/api/books", [fifth]],
    ]);
    const args = [
      "environment-build",
      primary,
      output,
      "--name",
      "books",
      "--seed",
      "empty=" + none.path,
      "--seed",
      "one=" + other.path,
      "--json",
    ];
    const plan = await cli.run({ arguments: [...args, "--dry-run"] });
    expect(plan.exitCode, JSON.stringify(plan.json)).toBe(0);
    expect(await readdir(root)).not.toContain("bundle");
    const result = await cli.run({ arguments: args });
    expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
    const report = environmentBuildReportSchema.parse(result.json);
    expect(plan.json).toMatchObject({
      seeds: report.seeds,
      files: expect.arrayContaining(report.files),
    });
    expect(report.seeds).toMatchObject([
      {
        name: "empty",
        entities: 0,
        checked_reads: 1,
        checked_writes: [],
        capture_evidence_id: none.id,
      },
      {
        name: "one",
        entities: 1,
        checked_reads: 2,
        checked_writes: ["post_books", "delete_books_by_id"],
        capture_evidence_id: other.id,
      },
    ]);
    expect(
      JSON.parse(await readFile(join(output, "seeds.json"), "utf8")),
    ).toEqual(report.seeds);
    expect((await readdir(join(output, "seeds"))).sort()).toEqual([
      "empty.json",
      "one.json",
    ]);
    const initial = join(output, "seeds", "one.json");
    const bytes = await readFile(initial);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(report.seeds?.[1]?.sha256).toBe(digest);
    expect(JSON.parse(bytes.toString())).toMatchObject({
      rea_state: { entities: [{ fields: fourth, record_ordinals: [] }] },
    });
    const probe = await save("probe", [list, remove, empty]);
    const env = join(output, "envs", "books");
    const compare = [
      "environment-compare",
      join(env, "manifest.json"),
      "--evidence",
      join(env, "evidence.json"),
      "--probe",
      probe.path,
      "--probe",
      probe.path,
      "--json",
    ];
    const selected = await cli.run({
      arguments: [...compare, "--initial-state", initial],
    });
    expect(selected.exitCode, JSON.stringify(selected.json)).toBe(0);
    expect(selected.json).toMatchObject({
      environment: { initial_state_sha256: digest },
      summary: { probes: 2, steps: 6, equal: 6 },
    });
    const original = await cli.run({ arguments: compare });
    expect(original.exitCode, original.stderr).toBe(0);
    expect(original.json).not.toHaveProperty(
      "environment.initial_state_sha256",
    );
    expect(original.json).not.toMatchObject({ summary: { equal: 6 } });
    const wrong = join(root, "wrong.json");
    await writeFile(
      wrong,
      bytes
        .toString()
        .replace(
          /"state_evidence_id":"[^"]+"/u,
          '"state_evidence_id":"different"',
        ),
    );
    const refused = await cli.run({
      arguments: [...compare, "--initial-state", wrong],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: {
        issues: [{ path: ["initial_state", "rea_state", "state_evidence_id"] }],
      },
    });
  },
);

cliTest(
  "rejects incompatible starts before publishing any bundle, even after a valid seed",
  async ({ cli }) => {
    const { root, save, primary, output } = await fixture();
    const good = await save("empty", [empty]);
    const cases: readonly (readonly TimedCaptureRow[])[] = [
      [["GET", "/api/books/1", FIRST_BOOK]],
      [["GET", "/api/books?limit=1", [fourth]]],
      [["GET", "/api/books", [fourth], 206]],
      [list, empty],
      [list, remove, list],
      // The missing-item answer would match exactly, but comes from a recording.
      [list, remove, ["GET", "/api/books/4", BOOK_NOT_FOUND, 404]],
      [["GET", "/api/books", [fourth], 200, { filter: "fourth" }]],
      [
        list,
        ["POST", "/api/exports", { queued: true }, 202, { format: "csv" }],
      ],
      [["GET", "/api/books", [fourth, fourth]]],
    ];
    for (const [index, rows] of cases.entries()) {
      const bad = await save(String(index), rows);
      const failed = await cli.run({
        arguments: [
          "environment-build",
          primary,
          output,
          "--seed",
          "good=" + good.path,
          "--seed",
          "bad=" + bad.path,
          "--json",
        ],
      });
      expect(failed.exitCode, JSON.stringify(failed.json)).toBe(1);
      expect(failed.json).toMatchObject({
        code: "invalid_request",
        details: { issues: [{ path: ["seeds", 1] }] },
      });
    }
    for (const spec of [
      "no-name",
      "=file.json",
      "../outside=invalid.json",
      "good=absent.json",
    ]) {
      const failed = await cli.run({
        arguments: [
          "environment-build",
          primary,
          output,
          "--seed",
          "good=" + good.path,
          "--seed",
          spec,
          "--json",
        ],
      });
      expect(failed.json).toMatchObject({
        code: "invalid_request",
        details: { issues: [{ path: ["seeds", 1] }] },
      });
    }
    expect(await readdir(root)).not.toContain("bundle");
  },
);
