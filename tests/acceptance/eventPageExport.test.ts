import { expect } from "vitest";
import { evtxLog } from "../fixtures/evtxLog.js";
import {
  eventBlock,
  metadataBlock,
  traceStream,
} from "../fixtures/netTrace.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest.for([
  ["inspect-evtx-archive", "csv", "--max-records", "chunks", "ordinal"],
  ["inspect-nettrace", "tsv", "--max-events", "providers", "name"],
] as const)(
  "exports event page offsets only for events in %s",
  async ([command, format, limit, sibling, column], { cli }) => {
    const path =
      command === "inspect-evtx-archive"
        ? await createTestTempFile("rea-events-", "input.evtx", evtxLog(2))
        : await createTestTempFile(
            "rea-events-",
            "input.nettrace",
            traceStream([
              metadataBlock([{ id: 1, provider: "Sample", eventId: 1 }]),
              eventBlock([{ sequence: 1 }, { sequence: 2 }]),
            ]),
          );
    const read = async (offset: number, table: string, field: string) => {
      const result = await cli.run({
        arguments: [
          command,
          path,
          limit,
          "1",
          "--offset",
          String(offset),
          "--format",
          format,
          "--filter-output",
          `normalized_result.${table}`,
          "--columns",
          field,
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const [header, ...rows] = result.stdout.trimEnd().split(/\r?\n/u);
      const meta = JSON.parse(header!.slice("# rea-delimited-v1 ".length));
      return { rows, pagination: meta.pagination };
    };
    for (const offset of [0, 1]) {
      const page = await read(offset, "events", "ordinal");
      expect(page.rows).toEqual(["ordinal", String(offset)]);
      expect(page.pagination).toEqual({
        offset,
        limit: 1,
        returned: 1,
        total: 2,
        next_offset: offset === 0 ? 1 : null,
      });
    }
    expect((await read(0, sibling, column)).pagination).toEqual({});
  },
);
