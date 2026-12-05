import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { DebArtifactReader } from "./DebArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const arMember = (name: string, payload: Uint8Array | string): Buffer => {
  const data =
    typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : Buffer.from(payload);
  const header = Buffer.alloc(60, 0x20);
  header.write(name.padEnd(16, " ").slice(0, 16), 0, "ascii");
  header.write("0", 16, "ascii");
  header.write("0", 28, "ascii");
  header.write("0", 34, "ascii");
  header.write("100644", 40, "ascii");
  header.write(String(data.length), 48, "ascii");
  header.write("`\n", 58, "ascii");
  return data.length % 2 === 1
    ? Buffer.concat([header, data, Buffer.from("\n", "ascii")])
    : Buffer.concat([header, data]);
};

const tarHeader = (
  name: string,
  size: number,
  mode = "0000755",
  typeFlag = "0",
): Buffer => {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, "utf8");
  header.write(mode, 100, "ascii");
  header.write("0000000", 108, "ascii");
  header.write("0000000", 116, "ascii");
  header.write(size.toString(8).padStart(11, "0"), 124, "ascii");
  header.write("00000000000", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
};

const buildHelloDeb = (
  binaryPayload: Buffer,
  entryName = "./usr/bin/hello",
): Buffer => {
  const padded = Buffer.alloc(Math.ceil(binaryPayload.length / 512) * 512, 0);
  binaryPayload.copy(padded);
  const tar = Buffer.concat([
    tarHeader(entryName, binaryPayload.length),
    padded,
    Buffer.alloc(1024, 0),
  ]);
  const dataTarGz = gzipSync(tar);
  const controlTarGz = gzipSync(Buffer.alloc(1024, 0));
  return Buffer.concat([
    Buffer.from("!<arch>\n", "ascii"),
    arMember("debian-binary", "2.0\n"),
    arMember("control.tar.gz", controlTarGz),
    arMember("data.tar.gz", dataTarGz),
  ]);
};

describe("DebArtifactReader", () => {
  it("lists and extracts a regular file (including leading ./) from a .deb data archive", async () => {
    const payload = Buffer.from("#!/bin/sh\necho hello\n", "utf8");
    const debPath = await createTestTempFile(
      "rea-deb-",
      "hello_2.10-3_amd64.deb",
      buildHelloDeb(payload),
    );
    const outputRoot = join(
      await createTestTempDirectory("rea-deb-out-"),
      "extracted",
    );

    const reader = new DebArtifactReader(debPath);
    const listed: { path: string; sourcePath?: string }[] = [];
    for await (const entry of reader.entries())
      listed.push({
        path: entry.path,
        ...(entry.sourcePath !== undefined
          ? { sourcePath: entry.sourcePath }
          : {}),
      });
    await reader.close();
    expect(listed).toEqual([
      { path: "usr/bin/hello", sourcePath: "./usr/bin/hello" },
    ]);

    const scope = new ArtifactResourceScope();
    try {
      await extractArtifact({
        inputPath: debPath,
        inputFormat: "deb",
        outputRoot,
        environment: {},
        integrityPolicy: "fail",
        resourceScope: scope,
      });
    } finally {
      await scope.close();
    }
    const extractedBytes = await readFile(join(outputRoot, "usr/bin/hello"));
    expect(Buffer.compare(extractedBytes, payload)).toBe(0);
    expect(createHash("sha256").update(extractedBytes).digest("hex")).toBe(
      createHash("sha256").update(payload).digest("hex"),
    );
  });
});
