import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";
import { apkSignatureResultSchema } from "../../src/domain/apkSignature/apkSignatureReport.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { zip64Tail } from "../fixtures/apkSignature/zip64Tail.js";
import { zipWith } from "../fixtures/apkSignature/v1SignatureBlock.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const inspectBoth = async (cli: TestCli, path: string) => {
  const output = await cli.run({
    arguments: [
      "inspect-apk-signature",
      path,
      "--detail",
      "complete",
      "--json",
    ],
  });
  const call = await cli.sharedMcpCall!();
  const response = await call("inspect_apk_signature", {
    path,
    detail: "complete",
  });
  return { output, response };
};

const expectUnsignedArchive = async (
  cli: TestCli,
  path: string,
  bytes: Uint8Array,
) => {
  await writeFile(path, bytes);
  const { output, response } = await inspectBoth(cli, path);
  expect(output.exitCode, output.stderr).toBe(0);
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  for (const value of [output.json, response.structuredContent]) {
    const evidence = parseEvidence(value);
    expect(evidence.subject).toMatchObject({
      local_path: path,
      identity: { sha256 },
    });
    expect(
      apkSignatureResultSchema.parse(evidence.normalized_result),
    ).toMatchObject({
      artifact: { path, bytes: bytes.length, sha256 },
      schemes: {
        v1: { present: false },
        v2: { present: false },
        v3: { present: false },
        "v3.1": { present: false },
      },
      runtime_execution: "not-performed",
    });
  }
  expect(Buffer.compare(await readFile(path), Buffer.from(bytes))).toBe(0);
};

const expectRefusal = async (
  cli: TestCli,
  path: string,
  bytes: Uint8Array,
  expected: Record<string, unknown>,
) => {
  await writeFile(path, bytes);
  const { output, response } = await inspectBoth(cli, path);
  expect(output.exitCode, output.stderr).toBe(1);
  const cliError = analysisErrorProjectionSchema.parse(output.json);
  expect(cliError).toMatchObject(expected);
  expect(output.json).not.toHaveProperty("normalized_result");
  expect(response).not.toHaveProperty("structuredContent.normalized_result");
  const mcpError = parseMcpToolError(response).error;
  expect(mcpError).toMatchObject(expected);
  expect(mcpError.message).toBe(cliError.message);
  expect(Buffer.compare(await readFile(path), Buffer.from(bytes))).toBe(0);
};

cliTest(
  "distinguishes damaged, undecoded, multi-disk and non-ZIP targets through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apk-zip64-framing-");
    const path = join(root, "selected.apk");
    const fixture = await zip64Tail();
    const { recordOffset, locatorOffset } = fixture;
    await expectUnsignedArchive(cli, path, fixture.bytes);
    const edited = (
      original: Uint8Array,
      edits: readonly (readonly [offset: number, value: number])[],
    ) => {
      const bytes = Uint8Array.from(original);
      const view = new DataView(bytes.buffer);
      for (const [offset, value] of edits) view.setUint32(offset, value, true);
      return bytes;
    };
    const target = {
      code: "unsupported_target",
      category: "unsupported_target",
    };
    await expectRefusal(
      cli,
      path,
      edited(fixture.bytes, [[recordOffset, 0x06064b51]]),
      {
        ...target,
        retryable: false,
        details: {
          path,
          failure_kind: "malformed",
          offset: recordOffset,
          reason: `Damaged ZIP/APK at byte ${String(recordOffset)}: invalid Zip64 EOCD signature.`,
        },
      },
    );
    await expectRefusal(
      cli,
      path,
      edited(fixture.bytes, [
        [locatorOffset + 4, 1],
        [locatorOffset + 16, 2],
        [locatorOffset + 8, 1000000],
      ]),
      {
        ...target,
        message: expect.stringContaining("multi-disk Zip64"),
        details: { path },
      },
    );
    const classic = await zipWith(
      [{ name: "classes.dex", data: "inert", stored: true }],
      { dataDescriptor: false },
    );
    await expectRefusal(
      cli,
      path,
      edited(classic, [[classic.length - 18, 1]]),
      {
        ...target,
        message: expect.stringContaining("multi-disk ZIP"),
        details: { path },
      },
    );
    await expectRefusal(
      cli,
      path,
      new TextEncoder().encode("not a ZIP archive at all"),
      {
        ...target,
        message: expect.stringContaining("not a ZIP/APK"),
        details: { path },
      },
    );
  },
);
