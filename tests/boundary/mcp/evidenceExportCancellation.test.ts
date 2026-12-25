import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { readEvidenceBundle } from "../../../src/application/EvidenceBundleFiles.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  serializeEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { EMPTY_PROCESS_CAPTURE_EXAMPLE } from "../../../src/domain/process/processCaptureExample.js";
import { PROCESS_PROVIDER } from "../../../src/domain/process/processEvidenceProvider.js";
import * as processCaptureParsing from "../../../src/domain/process/processCaptureParsing.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

it.each(["export_evidence_bundle", "import_evidence_bundle"] as const)(
  "stops process-capture validation when the SDK client cancels %s",
  async (name) => {
    const root = await createTestTempDirectory(
      "rea-evidence-validation-cancel-",
    );
    const path = join(root, "bundle.json");
    const writing = name === "export_evidence_bundle";
    const records = Array.from({ length: 3 }, (_, index) =>
      createEvidence(unknownTarget("not-observed"), PROCESS_PROVIDER, {
        predicateType: "rea.process-capture",
        operation: "capture_process_scenario",
        parameters: { fixture: index },
        result: EMPTY_PROCESS_CAPTURE_EXAMPLE,
        confidence: "observed",
        authority: "controlled-replay",
      }),
    );
    const original = writing
      ? "original destination"
      : serializeEvidenceBundle(createEvidenceBundle(records));
    await writeFile(path, original);
    const session = createTestBinarySession(() => {
      throw new Error("Evidence validation must not start a binary provider");
    });
    if (writing)
      for (const record of records)
        expect(session.recordEvidence(record).ok).toBe(true);

    const server = createServer({ kind: "session", session });
    const client = await linkFixtureClient(server, {
      name: "evidence-validation-cancellation",
      version: "1",
    });
    const controller = new AbortController();
    const reason = new Error("stop validating saved captures");
    let cancellation: NodeJS.Immediate | undefined;
    const parse = processCaptureParsing.safeParseProcessCapture;
    const parser = vi
      .spyOn(processCaptureParsing, "safeParseProcessCapture")
      .mockImplementationOnce((value) => {
        const result = parse(value);
        cancellation = setImmediate(() => controller.abort(reason));
        return result;
      });
    onTestFinished(async () => {
      if (cancellation !== undefined) clearImmediate(cancellation);
      parser.mockRestore();
      await client.close();
      await server.close();
      await session.close();
    });

    const request = {
      name,
      arguments: writing ? { path, overwrite: true } : { path },
    };
    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect(await server.drainRequests()).toBe(true);
    expect(parser.mock.calls.length).toBe(1);
    expect(await readFile(path, "utf8")).toBe(original);
    expect(await readdir(root)).toEqual(["bundle.json"]);
    expect(
      records.map((record) => session.hasEvidence(record.evidence_id)),
    ).toEqual(records.map(() => writing));
    await expect(client.ping()).resolves.toEqual({});

    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    const published = await readEvidenceBundle(path);
    if (!published.ok) throw published.error;
    expect(
      published.value.records.map(({ evidence_id }) => evidence_id).sort(),
    ).toEqual(records.map(({ evidence_id }) => evidence_id).sort());
    expect(
      records.every((record) => session.hasEvidence(record.evidence_id)),
    ).toBe(true);
  },
);

it.each([false, true])(
  "stops an SDK export cancellation before publication and keeps the same session usable (overwrite: %s)",
  async (overwrite) => {
    const root = await createTestTempDirectory("rea-mcp-export-cancel-");
    const path = join(root, "bundle.json");
    if (overwrite) await writeFile(path, "original destination");
    const session = createTestBinarySession(() => {
      throw new Error("Evidence export must not start a binary provider");
    });
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "fixture_observation",
        parameters: {},
        result: { observed: "雪😀" },
      },
    );
    expect(session.recordEvidence(evidence).ok).toBe(true);
    const server = createServer({ kind: "session", session });
    const client = new Client(
      {
        name: "evidence-export-cancellation",
        version: "1",
      },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const controller = new AbortController();
    const stagedWrite = phaseGate<string>();
    onTestFinished(async () => {
      controller.abort();
      stagedWrite.release();
      await client.close();
      await server.close();
      await session.close();
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const closeFile = OwnedStagedOutput.prototype.closeFile;
    const stagedClose = vi
      .spyOn(OwnedStagedOutput.prototype, "closeFile")
      .mockImplementationOnce(async function (this: OwnedStagedOutput) {
        await closeFile.call(this);
        await stagedWrite.hold(this.directory);
      });
    onTestFinished(() => stagedClose.mockRestore());
    const cancellation = client
      .callTool(
        { name: "export_evidence_bundle", arguments: { path, overwrite } },
        { signal: controller.signal },
      )
      .then(
        () => "completed",
        (error: unknown) => error,
      );
    const directory = await stagedWrite.reached(
      cancellation,
      "staged file close",
    );
    expect((await stat(join(directory, "content"))).size).toBeGreaterThan(0);
    controller.abort(new Error("SDK export cancellation verification"));
    expect(await cancellation).toMatchObject({
      message: expect.stringContaining("SDK export cancellation verification"),
    });
    await client.ping();
    stagedWrite.release();
    await expect
      .poll(() => readdir(root))
      .toEqual(overwrite ? ["bundle.json"] : []);
    if (overwrite)
      expect(await readFile(path, "utf8")).toBe("original destination");
    expect(session.hasEvidence(evidence.evidence_id)).toBe(true);
    await client.ping();
    const next = await client.callTool({
      name: "export_evidence_bundle",
      arguments: { path, overwrite },
    });
    expect(next.isError, JSON.stringify(next)).not.toBe(true);
    expect(await readEvidenceBundle(path)).toMatchObject({
      ok: true,
      value: {
        records: [
          {
            evidence_id: evidence.evidence_id,
            normalized_result: evidence.normalized_result,
          },
        ],
      },
    });
    await client.ping();
  },
);
