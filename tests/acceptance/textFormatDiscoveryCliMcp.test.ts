import { afterAll, expect } from "vitest";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import {
  READABLE_TEXT_FORMATS,
  REFUSED_TEXT_FORMATS,
} from "../fixtures/textFormats.js";
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import { fileInspectionTest } from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const cli = createCliCommandSession();
afterAll(() => cli.close());
const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
const runCli = (command: string, path: string) =>
  cli.run({
    arguments: [command, path, "--json"],
    cwd: process.cwd(),
    environment,
  });

const inspectionOf = (reply: unknown) =>
  artifactInspectionResultSchema.parse(parseEvidence(reply).normalized_result);

fileInspectionTest(
  "names a text format's reader, which accepts the same file",
  async ({ client }) => {
    for (const { name, file, bytes, format } of READABLE_TEXT_FORMATS) {
      const path = await createTestTempFile("rea-text-format-", file, bytes);
      const result = await runCli("inspect-artifact", path);
      expect(result.exitCode, `${name}: ${result.stderr}`).toBe(0);
      const inspection = inspectionOf(
        await callStructured(client, "inspect_artifact", {
          path,
          detail: "complete",
        }),
      );
      expect(inspection.subject.root_format, name).toBe(format);
      expect(inspection.next_probes, name).toHaveLength(1);
      expect(inspectionOf(result.json).next_probes).toEqual(
        inspection.next_probes,
      );

      const reader = inspection.next_probes[0]!.operation;
      const read = await runCli(reader.replaceAll("_", "-"), path);
      expect(read.exitCode, `${name}: ${read.stderr}`).toBe(0);
      expect(parseEvidence(read.json).normalized_result).toMatchObject({
        artifact: { sha256: inspection.subject.root_sha256 },
      });
      await callStructured(client, reader, { path });
    }
  },
);

fileInspectionTest(
  "routes a malformed document to the reader that explains its error",
  async ({ client }) => {
    for (const [file, text, message] of [
      [
        "openapi.json",
        '{"openapi":"3.0.0","paths":{,}}',
        "JSON input is not valid JSON",
      ],
      [
        "pom.xml",
        '<project xmlns="http://maven.apache.org/POM/4.0.0"><artifactId></project>',
        "not well-formed XML",
      ],
    ] as const) {
      const path = await createTestTempFile("rea-text-format-", file, text);
      const { next_probes } = inspectionOf(
        await callStructured(client, "inspect_artifact", {
          path,
          detail: "complete",
        }),
      );
      expect(next_probes).toHaveLength(1);
      const failure = parseMcpToolError(
        await client.callTool({
          name: next_probes[0]!.operation,
          arguments: { path },
        }),
      );
      expect(JSON.stringify(failure)).toContain(message);
    }
  },
);

fileInspectionTest(
  "keeps other XML and JSON files refused at first contact",
  async ({ client }) => {
    for (const { name, file, bytes } of REFUSED_TEXT_FORMATS) {
      const path = await createTestTempFile("rea-text-format-", file, bytes);
      const result = await runCli("inspect-artifact", path);
      expect(result.exitCode, name).toBe(1);
      const expected = {
        code: "target_unavailable",
        details: { constraint: "file_format_rejected" },
      };
      expect(result.json, name).toMatchObject(expected);
      expect(
        parseMcpToolError(
          await client.callTool({
            name: "inspect_artifact",
            arguments: { path },
          }),
        ),
        name,
      ).toMatchObject({ error: expected });
    }
  },
);
