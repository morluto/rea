import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { describe, expect, it } from "vitest";

import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import { BunStandaloneArtifactReader } from "../../../src/artifacts/BunStandaloneArtifactReader.js";
import {
  bunModuleGraphPayload,
  elfAppendedBunPayload,
} from "../../../src/artifacts/bun/BunStandalone.fixture.js";
import { dotnetBundleFixture } from "../../../src/artifacts/dotnet/DotnetBundle.fixture.js";
import { DotnetBundleArtifactReader } from "../../../src/artifacts/DotnetBundleArtifactReader.js";
import { HexRecordArtifactReader } from "../../../src/artifacts/HexRecordArtifactReader.js";
import {
  cArchiveExecutable,
  storedMember,
} from "../../../src/artifacts/pyinstaller/CArchive.fixture.js";
import { PyInstallerArtifactReader } from "../../../src/artifacts/PyInstallerArtifactReader.js";
import { intelHexRecord } from "../../../src/domain/firmware/hexRecords.fixture.js";
import { ZipArtifactReader } from "../../../src/resources/index.js";
import { asarHeaderBytes } from "../../fixtures/asarHeader.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

const zip = async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("member", new TextReader("data"));
  return writer.close();
};

const file = (bytes: string | Uint8Array) =>
  createTestTempFile("rea-paused-inventory-", "input", bytes);

describe.each([
  {
    format: "ASAR",
    open: async () =>
      new AsarArtifactReader(
        await file(asarHeaderBytes('{"files":{"x":{"size":0,"offset":"0"}}}')),
      ),
  },
  {
    format: "Bun",
    open: async () =>
      new BunStandaloneArtifactReader(
        await file(
          elfAppendedBunPayload(
            bunModuleGraphPayload({
              modules: [{ name: "main.js", contents: Buffer.from("body") }],
            }),
          ),
        ),
      ),
  },
  {
    format: ".NET bundle",
    open: async () =>
      new DotnetBundleArtifactReader(
        await file(
          dotnetBundleFixture([{ path: "member", bytes: Buffer.from("x") }])
            .bytes,
        ),
      ),
  },
  {
    format: "Intel HEX",
    open: async () =>
      new HexRecordArtifactReader(
        await file(`${intelHexRecord(0, 0, [1])}\n:00000001FF\n`),
        "intel-hex",
      ),
  },
  {
    format: "PyInstaller",
    open: async () =>
      new PyInstallerArtifactReader(
        await file(
          cArchiveExecutable({
            layout: "2.1",
            pythonVersion: 311,
            members: [storedMember("data", "x", Buffer.from("x"))],
          }),
        ),
      ),
  },
  {
    format: "ZIP",
    open: async () => new ZipArtifactReader(await file(await zip()), "zip"),
  },
])("a paused $format inventory", ({ open }) => {
  it.each([
    ["close", "unavailable"],
    ["cancel", "cancelled"],
  ])("does not complete after %s", async (interruption, reason) => {
    const reader = closedAfterTest(await open());
    const controller = new AbortController();
    const entries = reader.entries(controller.signal)[Symbol.asyncIterator]();
    expect((await entries.next()).done).toBe(false);
    if (interruption === "close") await reader.close();
    else controller.abort();
    await expect(entries.next()).rejects.toMatchObject({ reason });
  });
});
