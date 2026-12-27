import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect } from "vitest";

import type { CompareReport } from "../../../src/application/environment/environmentCompare.js";
import { timedCaptureEvidence } from "../../fixtures/analysisView.js";
import { environmentStateServeFixture } from "../../fixtures/environmentServe.js";
import {
  BOOK_NOT_FOUND,
  BOOK_ROWS,
  book,
} from "../../fixtures/environmentStateWrites.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

describe("rea environment-compare difference coverage", () => {
  cliTest(
    "discloses the bounded differences in ordinary and full output",
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-environment-compare-coverage-",
      );
      const counts = [0, 19, 20, 21, 25];
      const originals = new Map<string, string>();
      for (const [name, value] of [
        ["capture", 0],
        ["probe", 1],
      ] as const) {
        const entries = counts.map((count, index) => {
          const text = JSON.stringify(
            Object.fromEntries(
              Array.from({ length: count }, (_, field) => [
                `field${String(field).padStart(2, "0")}`,
                value,
              ]),
            ),
          );
          return {
            startedDateTime: new Date(
              Date.parse("2026-10-27T20:00:00Z") + index * 1000,
            ).toISOString(),
            time: 0,
            cache: {},
            timings: { send: 0, wait: 0, receive: 0 },
            request: {
              method: "GET",
              url: `https://app.example/api/config${String(count)}`,
              httpVersion: "HTTP/1.1",
              headers: [],
              queryString: [],
              cookies: [],
              headersSize: -1,
              bodySize: 0,
            },
            response: {
              status: 200,
              statusText: "OK",
              httpVersion: "HTTP/1.1",
              headers: [],
              cookies: [],
              redirectURL: "",
              headersSize: -1,
              bodySize: -1,
              content: {
                mimeType: "application/json",
                size: Buffer.byteLength(text),
                text,
              },
            },
          };
        });
        const har = join(root, `${name}.har`);
        const text = JSON.stringify({
          log: {
            version: "1.2",
            creator: { name: "coverage-test", version: "1" },
            entries,
          },
        });
        await writeFile(har, text);
        originals.set(har, text);
        const captured = await cli.run({
          arguments: ["inspect-web-network-capture", har, "har", "--json"],
        });
        expect(captured.exitCode, captured.stderr).toBe(0);
        const path = join(root, `${name}.json`);
        const evidence = JSON.stringify(captured.json);
        await writeFile(path, evidence);
        originals.set(path, evidence);
      }
      const view = join(root, "view.json");
      await writeFile(
        view,
        JSON.stringify({
          source: {
            kind: "inline",
            evidence: JSON.parse(originals.get(join(root, "capture.json"))!),
          },
          view: { kind: "environment-manifest" },
        }),
      );
      const projected = await cli.run({
        arguments: ["inspect-analysis-view", view, "--json"],
      });
      expect(projected.exitCode, projected.stderr).toBe(0);
      const manifest = join(root, "manifest.json");
      const manifestText = JSON.stringify(projected.json);
      await writeFile(manifest, manifestText);
      originals.set(manifest, manifestText);
      const args = [
        "environment-compare",
        manifest,
        "--evidence",
        join(root, "capture.json"),
        "--probe",
        join(root, "probe.json"),
        "--json",
      ];
      const result = await cli.run({ arguments: args });
      expect(result.exitCode, result.stderr).toBe(0);
      const report = result.json as CompareReport;
      expect(report).toMatchObject({
        status: "complete",
        summary: { steps: 5, equal: 1, categories: { value: 4 } },
      });
      expect(report.probes[0]!.results).toHaveLength(counts.length);
      for (const [index, count] of counts.entries()) {
        const step = report.probes[0]!.results[index]!;
        expect(step).toMatchObject({
          equal: count === 0,
          equal_ignoring_order: count === 0,
          categories: count === 0 ? [] : ["value"],
          differences_total: count,
          differences_omitted: Math.max(0, count - 20),
          differences_truncated: count > 20,
        });
        expect(step.differences).toHaveLength(Math.min(count, 20));
        if (count >= 20)
          expect(step.differences.at(-1)?.pointer).toBe("/field19");
      }
      const full = await cli.run({ arguments: [...args, "--full-output"] });
      expect(full.exitCode, full.stderr).toBe(0);
      expect(full.json).toMatchObject({ data: report });
      for (const [path, text] of originals)
        expect(await readFile(path, "utf8")).toBe(text);
    },
  );
});

const writeCompareFiles = async (root: string) => {
  const fixture = environmentStateServeFixture(timedCaptureEvidence(BOOK_ROWS));
  const first = book(101, "First Book", "2026-10-20T09:00:00Z");
  const second = book(102, "Second Book", "2026-10-20T10:00:00Z");
  const probe = timedCaptureEvidence([
    ["GET", "/api/books", [first, second]],
    ["DELETE", "/api/books/102", "", 204],
    ["GET", "/api/books/102", BOOK_NOT_FOUND, 404],
  ]);
  const paths = {
    manifest: join(root, "manifest.json"),
    capture: join(root, "capture.json"),
    probe: join(root, "probe.json"),
    shorter: join(root, "shorter.json"),
  };
  await writeFile(paths.manifest, JSON.stringify(fixture.manifest));
  await writeFile(paths.capture, JSON.stringify(fixture.capture));
  await writeFile(paths.probe, JSON.stringify(probe));
  await writeFile(
    paths.shorter,
    JSON.stringify(timedCaptureEvidence([["GET", "/api/books", [first]]])),
  );
  return paths;
};

describe("rea environment-compare probes", () => {
  cliTest(
    "compares the served environment with each probe of the re-seeded application and prints the report",
    async ({ cli }) => {
      const files = await writeCompareFiles(
        await createTestTempDirectory("rea-environment-compare-cli-"),
      );
      const result = await cli.run({
        arguments: [
          "environment-compare",
          files.manifest,
          "--evidence",
          files.capture,
          "--probe",
          files.probe,
          "--probe",
          files.shorter,
          "--json",
        ],
      });
      expect(result.exitCode).toBe(0);
      expect(result.json).toMatchObject({
        status: "complete",
        environment: { state: "served" },
        summary: { probes: 2, steps: 4, equal: 3, agreement: 0.75 },
        probes: [
          { label: "probe.json", ids_mapped: 2 },
          { label: "shorter.json", ids_mapped: 1 },
        ],
      });
    },
  );

  cliTest(
    "refuses a probe that is not capture Evidence and names it",
    async ({ cli }) => {
      const files = await writeCompareFiles(
        await createTestTempDirectory("rea-environment-compare-refusal-cli-"),
      );
      const result = await cli.run({
        arguments: [
          "environment-compare",
          files.manifest,
          "--evidence",
          files.capture,
          "--probe",
          files.manifest,
          "--json",
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "environment-compare",
          issues: [{ path: ["probe", 0] }],
        },
      });
    },
  );
});
