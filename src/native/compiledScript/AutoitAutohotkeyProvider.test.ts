import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  AU3_CONTAINER_MAGIC,
  inspectAutoitAutohotkeyInputSchema,
} from "../../domain/native/autoitAutohotkey.js";
import { peResourceFixture } from "../../domain/pe/peResources.fixture.js";
import * as ranges from "../../filesystem/readFileHandleRange.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { AutoitAutohotkeyProvider } from "./AutoitAutohotkeyProvider.js";

const RT_RCDATA = 10;
const AHK_TEXT = "; <COMPILER: v1.1.37.01>\nMsgBox, Hello\n";
const au3 = (subtype: string, body = "encrypted") =>
  Buffer.concat([AU3_CONTAINER_MAGIC, Buffer.from(subtype), Buffer.from(body)]);

const inspect = async (
  bytes: Buffer,
  input: {
    readonly max_entries?: number;
    readonly max_file_bytes?: number;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-autoit-ahk-provider-");
  const path = join(root, "sample.exe");
  await writeFile(path, bytes);
  const provider = new AutoitAutohotkeyProvider();
  try {
    return await provider.inspect(
      inspectAutoitAutohotkeyInputSchema.parse({ path, ...input }),
    );
  } finally {
    await provider.close();
  }
};

const report = async (
  bytes: Buffer,
  input: Parameters<typeof inspect>[1] = {},
) => {
  const result = await inspect(bytes, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const rcdata = (name: string | number, payload: Buffer) => ({
  type: RT_RCDATA,
  name,
  language: 1033,
  payload,
});

describe("AutoHotkey script resources", () => {
  it("returns the named Ahk2Exe script with its range, digest and text", async () => {
    const payload = Buffer.from(AHK_TEXT);
    const { bytes } = peResourceFixture(true, [
      rcdata(">AUTOHOTKEY SCRIPT<", payload),
    ]);
    const value = await report(bytes);
    expect(value.verdict).toMatchObject({
      status: "identified",
      compiler: "autohotkey",
    });
    expect(value.architecture).toBe("x86_64");
    const [script] = value.autohotkey_scripts;
    expect(script).toMatchObject({
      resource: { kind: "name", name: ">AUTOHOTKEY SCRIPT<" },
      bytes: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
      compiler_version: "1.1.37.01",
      encoding: "utf-8",
      text: AHK_TEXT,
    });
    expect(
      bytes
        .subarray(script!.offset, script!.offset + script!.bytes)
        .equals(payload),
    ).toBe(true);
  });

  it("accepts RCDATA #1 only when it starts with the compiler line", async () => {
    const tagged = await report(
      peResourceFixture(false, [rcdata(1, Buffer.from(AHK_TEXT))]).bytes,
    );
    expect(tagged.autohotkey_scripts).toMatchObject([
      { resource: { kind: "id", id: 1 }, compiler_version: "1.1.37.01" },
    ]);
    const unrelated = await report(
      peResourceFixture(false, [rcdata(1, Buffer.from("MsgBox, Hello\n"))])
        .bytes,
    );
    expect(unrelated.autohotkey_scripts).toEqual([]);
    expect(unrelated.verdict.unknown_reason).toBe("no_markers");
  });

  it("keeps the compiler line of an ID 1 script whose body is not UTF-8", async () => {
    const payload = Buffer.concat([
      Buffer.from("; <COMPILER: v1.1.37.01>\n"),
      Buffer.from([0xff, 0xfe, 0x0a]),
    ]);
    const value = await report(
      peResourceFixture(false, [rcdata(1, payload)]).bytes,
    );
    expect(value.autohotkey_scripts).toMatchObject([
      {
        resource: { kind: "id", id: 1 },
        compiler_version: "1.1.37.01",
        encoding: "not-utf-8",
        text: null,
      },
    ]);
  });

  it("rules out a large unrelated ID 1 resource without reading it", async () => {
    const payload = Buffer.alloc(256 * 1024, 0x41);
    const value = await report(
      peResourceFixture(false, [rcdata(1, payload)], payload.length + 4096)
        .bytes,
      { max_file_bytes: 64 * 1024 },
    );
    expect(value.autohotkey_scripts).toEqual([]);
    expect(value.verdict.unknown_reason).toBe("no_markers");
  });

  it("keeps a named script that is not UTF-8 without text", async () => {
    const value = await report(
      peResourceFixture(false, [
        rcdata(">AUTOHOTKEY SCRIPT<", Buffer.from([0x3b, 0xff, 0xfe, 0x0a])),
      ]).bytes,
    );
    expect(value.autohotkey_scripts).toMatchObject([
      { encoding: "not-utf-8", text: null, compiler_version: null },
    ]);
    expect(value.verdict.compiler).toBe("autohotkey");
  });
});

describe("AutoIt containers", () => {
  it("identifies the EA06 container in RCDATA SCRIPT", async () => {
    const payload = au3("EA06");
    const value = await report(
      peResourceFixture(false, [rcdata("SCRIPT", payload)]).bytes,
    );
    expect(value.verdict).toMatchObject({
      status: "identified",
      compiler: "autoit",
    });
    expect(value.autoit_containers).toMatchObject([
      { location: "rcdata-script", bytes: payload.length, subtype: "EA06" },
    ]);
  });

  it("identifies an EA05 container at the overlay start", async () => {
    const image = peResourceFixture(false, [
      rcdata(7, Buffer.from("unrelated")),
    ]).bytes;
    const overlay = au3("EA05");
    const value = await report(Buffer.concat([image, overlay]));
    expect(value.autoit_containers).toEqual([
      {
        location: "overlay",
        offset: image.length,
        bytes: overlay.length,
        subtype: "EA05",
        subtype_hex: "45413035",
      },
    ]);
  });

  it("ignores AU3 bytes that are not at the overlay start", async () => {
    const image = peResourceFixture(false, [
      rcdata(7, Buffer.from("unrelated")),
    ]).bytes;
    const value = await report(
      Buffer.concat([image, Buffer.from("padding"), au3("EA05")]),
    );
    expect(value.autoit_containers).toEqual([]);
  });

  it("reads an .a3x file as one container", async () => {
    const bytes = au3("EA06", "compiled script");
    const value = await report(bytes);
    expect(value).toMatchObject({
      format: "a3x",
      architecture: null,
      verdict: { compiler: "autoit" },
      autoit_containers: [
        { location: "file-start", offset: 0, bytes: bytes.length },
      ],
    });
  });
});

describe("unknown verdicts", () => {
  it("reports both payload kinds as conflicting", async () => {
    const value = await report(
      peResourceFixture(false, [
        rcdata(">AUTOHOTKEY SCRIPT<", Buffer.from(AHK_TEXT)),
        rcdata("SCRIPT", au3("EA06")),
      ]).bytes,
    );
    expect(value.verdict).toMatchObject({
      status: "unknown",
      unknown_reason: "conflicting_markers",
    });
  });

  it("reports a UPX-packed image without payloads as packed", async () => {
    const { bytes, sectionAt } = peResourceFixture(false, [
      rcdata(7, Buffer.from("unrelated")),
    ]);
    bytes.fill(0, sectionAt, sectionAt + 8);
    bytes.write("UPX1", sectionAt, "ascii");
    const value = await report(bytes);
    expect(value.packer_sections).toEqual(["UPX1"]);
    expect(value.verdict.unknown_reason).toBe("packed");
  });
});

describe("failures", () => {
  it("refuses a file that is neither PE nor .a3x", async () => {
    const result = await inspect(Buffer.from("not an executable"));
    if (result.ok) throw new Error("Expected a target failure");
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });

  it("stops at max_entries with a capacity limit", async () => {
    const result = await inspect(
      peResourceFixture(false, [
        rcdata(1, Buffer.from("a")),
        rcdata(2, Buffer.from("b")),
        rcdata(3, Buffer.from("c")),
      ]).bytes,
      { max_entries: 1 },
    );
    if (result.ok) throw new Error("Expected a refusal");
    const error = result.error as AnalysisResourceConstraintError;
    expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(error.resource).toBe("capacity");
    expect(error.reportedLimits).toMatchObject({ max_entries: 1 });
    expect(projectAnalysisError(error).details).toMatchObject({
      reported_limits: { boundary: "max_entries", lower_bound: 4 },
      limit: { parameter: "max_entries", effective_value: 1 },
    });
  });

  it("reports the fixed entry ceiling for a directory beyond max_entries", async () => {
    const { bytes, directoryOffsets } = peResourceFixture(
      true,
      [rcdata(1, Buffer.alloc(65_537 * 8))],
      1024 * 1024,
    );
    const directory = directoryOffsets[0]!;
    bytes.writeUInt16LE(2, directory + 12);
    bytes.writeUInt16LE(65_535, directory + 14);
    const result = await inspect(bytes, { max_entries: 16 });
    if (result.ok) throw new Error("Expected a refusal");
    const { details } = projectAnalysisError(result.error);
    expect(details).not.toHaveProperty("limit");
    expect(details).toMatchObject({
      reported_limits: {
        boundary: "max_entries",
        maximum: 16,
        lower_bound: 65_537,
      },
      refusal: { kind: "fixed_ceiling", limit: 65_536, unit: "count" },
    });
  });
});

describe("short reads", () => {
  it.each([
    {
      region: "script",
      at: ">AUTOHOTKEY SCRIPT<",
      payload: Buffer.from(AHK_TEXT),
    },
    { region: "AutoIt container", at: "SCRIPT", payload: au3("EA06") },
  ])(
    "rejects a short $region read before reporting a verdict",
    async ({ at, payload }) => {
      const { bytes } = peResourceFixture(false, [rcdata(at, payload)]);
      const payloadAt = bytes.indexOf(payload);
      const read = ranges.readFileHandleRange;
      const spy = vi
        .spyOn(ranges, "readFileHandleRange")
        .mockImplementation(async (...args) => {
          const range = await read(...args);
          return args[1] === payloadAt ? range.subarray(0, -1) : range;
        });
      try {
        const result = await inspect(bytes);
        if (result.ok) throw new Error("Expected a changed artifact");
        expect(result.error).toMatchObject({
          _tag: "AnalysisArtifactChangedError",
          integrityCheck: "read-coverage",
        });
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe("incomplete resource walks", () => {
  it("fails instead of reporting no markers when the walk is stopped early", async () => {
    const result = await inspect(
      peResourceFixture(false, [
        rcdata(7, Buffer.from("a")),
        rcdata(8, Buffer.from("b")),
      ]).bytes,
      { max_entries: 1 },
    );
    if (result.ok) throw new Error("Expected a refusal");
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      resource: "capacity",
    });
  });

  it("fails when a declared resource root is too short for its header", async () => {
    const { bytes, directoryAt } = peResourceFixture(false, [
      rcdata(7, Buffer.from("a")),
    ]);
    const rva = bytes.readUInt32LE(directoryAt);
    const size = bytes.readUInt32LE(directoryAt + 4);
    bytes.writeUInt32LE(rva + size - 8, directoryAt);
    const result = await inspect(bytes);
    if (result.ok) throw new Error("Expected a malformed target");
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });

  it("fails on a resource directory that cannot be read", async () => {
    const { bytes, directoryOffsets } = peResourceFixture(false, [
      rcdata(7, Buffer.from("a")),
    ]);
    bytes.writeUInt16LE(0xffff, directoryOffsets[0]! + 14);
    const result = await inspect(bytes);
    if (result.ok) throw new Error("Expected a malformed target");
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });
});
