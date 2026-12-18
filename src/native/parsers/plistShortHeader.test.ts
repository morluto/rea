import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../application/BinaryTargetResolver.js";
import { hasBinaryPlistHeaderPrefix } from "../../domain/apple/appleArchiveFormat.js";
import { recognizeBoundedArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import { recognitionInput } from "../../../tests/fixtures/artifactFormatRecognition.js";
import { parsePlistBinary } from "./plist.js";

const shortHeader = Buffer.from("bplist", "latin1");

const resolveShortHeader = async (bytes: Buffer) => {
  const directory = await mkdtemp(join(tmpdir(), "rea-bplist-short-"));
  const path = join(directory, "short.bin");
  await writeFile(path, bytes);
  return parseBinaryTarget(path);
};

it("recognizes a cut binary plist header as plist", async () => {
  expect(hasBinaryPlistHeaderPrefix(shortHeader)).toBe(true);
  expect(
    recognizeBoundedArtifactFormat({
      ...recognitionInput(shortHeader),
      xmlPlistSignature: false,
    }),
  ).toBe("plist");
  expect(await resolveShortHeader(shortHeader)).toMatchObject({
    ok: true,
    value: { format: "plist" },
  });
});

it("keeps the complete binary plist revision check", () => {
  const signature = (header: string) =>
    hasBinaryPlistHeaderPrefix(Buffer.from(header, "latin1"));
  expect(signature("bplist0")).toBe(true);
  expect(signature("bplist00")).toBe(true);
  expect(signature("bplist01")).toBe(true);
  expect(signature("bplist02")).toBe(false);
  expect(signature("bplist10")).toBe(false);
});

it("reports a cut binary plist header as truncated", () => {
  const parsed = parsePlistBinary(shortHeader);
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error.cause).toMatchObject({
    failure: {
      kind: "truncated",
      format: "plist",
      detail: "binary plist trailer is truncated",
    },
  });
});
