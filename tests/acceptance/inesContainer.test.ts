import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { inesFixture } from "../fixtures/ines.js";
import { writeOrderedZip } from "../fixtures/artifactEntryOrder.js";
import { ZIP_PACKAGE_FORMATS } from "../../src/domain/zipPackageFormat.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { OPEN_BINARY_TOOL_CONTRACT } from "../../src/contracts/openBinaryToolContract.js";
import { SESSION_TOOL_CONTRACTS } from "../../src/contracts/sessionToolContracts.js";
import { buildBinary } from "plist";

cliTest(
  "refuses extraction after an already open plist is replaced through MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ines-plist-refresh-");
    const path = join(root, "source.bin");
    await writeFile(path, buildBinary({ value: "old" }));
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened.structuredContent)).not.toBe(
      true,
    );
    expect(
      OPEN_BINARY_TOOL_CONTRACT.outputSchema.parse(opened.structuredContent)
        .result,
    ).toMatchObject({ format: "plist" });
    const bytes = inesFixture();
    await writeFile(path, bytes);
    const extracted = await call("extract_artifact", {});
    expect(extracted.isError).toBe(true);
    expect(JSON.stringify(parseMcpToolError(extracted))).toContain(
      "Artifact format has no extraction reader: plist",
    );
    await call("close_binary", {});
  },
);

cliTest(
  "refreshes an iNES path through MCP for every ZIP package family",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ines-zip-refresh-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const format of ZIP_PACKAGE_FORMATS) {
      const path = join(
        root,
        `cartridge.${format === "app-pack" ? "app" : format}`,
      );
      await writeFile(path, inesFixture());
      const first = await call("open_binary", { path });
      expect(first.isError, JSON.stringify(first)).not.toBe(true);
      await writeOrderedZip(path, ["payload.txt"]);
      const refreshed = await call("open_binary", { path });
      expect(
        refreshed.isError,
        JSON.stringify({ format, response: refreshed }),
      ).not.toBe(true);
      expect(
        OPEN_BINARY_TOOL_CONTRACT.outputSchema.parse(
          refreshed.structuredContent,
        ).result,
      ).toMatchObject({ kind: "archive", format });
      const session = await call("binary_session", {});
      expect(
        session.isError,
        JSON.stringify(session.structuredContent),
      ).not.toBe(true);
      expect(
        contractNamed(
          SESSION_TOOL_CONTRACTS,
          "binary_session",
        ).outputSchema.parse(session.structuredContent).result,
      ).toMatchObject({ open: true, kind: "archive", format });
    }
  },
);
