import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../application/BinaryTargetResolver.js";
import {
  endsInsideBinaryPlistMagic,
  hasBinaryPlistHeaderPrefix,
} from "../../domain/apple/appleArchiveFormat.js";
import { recognizeBoundedArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import { recognitionInput } from "../../../tests/fixtures/artifactFormatRecognition.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { parsePlistBinary } from "./plist.js";

const shortHeader = Buffer.from("bplist", "latin1");

const resolveShortHeader = async (bytes: Buffer) => {
  const path = await createTestTempFile(
    "rea-bplist-short-",
    "short.bin",
    bytes,
  );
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
  expect(parsed.error).toMatchObject({
    failure: {
      kind: "truncated",
      format: "plist",
      detail: "binary plist header is truncated",
      field: "header",
      offset: 0,
      extent: { availableBytes: 6, requiredBytes: 8 },
    },
  });
});

it("recognizes a file that ends inside the binary plist magic", async () => {
  const cutMagic = Buffer.from("bpli", "latin1");
  expect(endsInsideBinaryPlistMagic(cutMagic, 4)).toBe(true);
  expect(endsInsideBinaryPlistMagic(cutMagic, 64)).toBe(false);
  expect(endsInsideBinaryPlistMagic(Buffer.from("bplj", "latin1"), 4)).toBe(
    false,
  );
  expect(
    recognizeBoundedArtifactFormat({
      ...recognitionInput(cutMagic),
      xmlPlistSignature: false,
    }),
  ).toBe("plist");
  expect(await resolveShortHeader(cutMagic)).toMatchObject({
    ok: true,
    value: { format: "plist" },
  });
  const parsed = parsePlistBinary(cutMagic);
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error).toMatchObject({
    failure: {
      kind: "truncated",
      format: "plist",
      field: "header",
      offset: 0,
      extent: { availableBytes: 4, requiredBytes: 8 },
    },
  });
});
