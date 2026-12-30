import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { createNugetNupkgService } from "../../../src/composition/nugetNupkg.js";
import { createPythonWheelService } from "../../../src/composition/pythonWheel.js";
import { createVsixPackageService } from "../../../src/composition/vsixPackage.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const readers = [
  {
    name: "NuGet",
    subject: "NuGet package",
    format: "nuget-nupkg",
    file: "Demo.Package.1.0.0.nupkg",
    service: createNugetNupkgService,
  },
  {
    name: "Python wheel",
    subject: "Python wheel",
    format: "python-wheel",
    file: "demo-1.0-py3-none-any.whl",
    service: createPythonWheelService,
  },
  {
    name: "VSIX",
    subject: "VS Code extension",
    format: "vsix-package",
    file: "demo.hello-1.2.3.vsix",
    service: createVsixPackageService,
  },
] as const;

type Reader = (typeof readers)[number];

const signature = (third: number, fourth: number, bytes: number, fill = 0) =>
  Buffer.concat([
    Buffer.from([0x50, 0x4b, third, fourth]),
    Buffer.alloc(bytes - 4, fill),
  ]);

const inspect = async (reader: Reader, bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-zip-short-archive-");
  const path = join(root, reader.file);
  await writeFile(path, bytes);
  const service = reader.service();
  onTestFinished(() => service.close());
  return service.inspect({ path });
};

const refusal = async (reader: Reader, bytes: Buffer) => {
  const result = await inspect(reader, bytes);
  if (result.ok) throw new Error("expected a refusal");
  return projectAnalysisError(result.error);
};

const truncated = (
  reader: Reader,
  detail: string,
  availableBytes: number,
  requiredBytes: number,
) => ({
  code: "unsupported_target",
  details: {
    failure_kind: "truncated",
    format: reader.format,
    reason: `${reader.subject} ${detail}.`,
    offset: 0,
    field: "header",
    available_bytes: availableBytes,
    required_bytes: requiredBytes,
  },
});

describe.each(readers)("$name short ZIP framing", (reader) => {
  it.each([4, 21, 22, 29])(
    "reports a %i-byte file opened by a local header signature as a truncated local header",
    async (size) => {
      await expect(
        refusal(reader, signature(3, 4, size)),
      ).resolves.toMatchObject(
        truncated(
          reader,
          "ends inside its 30-byte ZIP local file header",
          size,
          30,
        ),
      );
    },
  );

  it("reports the same truncated local header when the bytes after the signature are not ZIP fields", async () => {
    await expect(
      refusal(reader, signature(3, 4, 21, 0xff)),
    ).resolves.toMatchObject(
      truncated(
        reader,
        "ends inside its 30-byte ZIP local file header",
        21,
        30,
      ),
    );
  });

  it.each([4, 21])(
    "reports a %i-byte file opened by an end-of-central-directory signature as a truncated EOCD record",
    async (size) => {
      await expect(
        refusal(reader, signature(5, 6, size)),
      ).resolves.toMatchObject(
        truncated(reader, "ends inside its 22-byte ZIP EOCD record", size, 22),
      );
    },
  );

  it.each([
    ["ZIP64 EOCD record", 4, 56, 6, 6],
    ["ZIP64 EOCD record", 55, 56, 6, 6],
    ["ZIP data descriptor", 4, 16, 7, 8],
    ["ZIP data descriptor", 15, 16, 7, 8],
  ] as const)(
    "reports a cut %s of %i bytes as truncated",
    async (label, size, requiredBytes, third, fourth) => {
      await expect(
        refusal(reader, signature(third, fourth, size)),
      ).resolves.toMatchObject(
        truncated(
          reader,
          `ends inside its ${String(requiredBytes)}-byte ${label}`,
          size,
          requiredBytes,
        ),
      );
    },
  );

  it.each([
    ["ZIP64 EOCD record", 56, 6, 6],
    ["ZIP data descriptor", 16, 7, 8],
    ["ZIP data descriptor", 21, 7, 8],
  ] as const)(
    "keeps a %s of %i bytes that holds its fixed fields malformed",
    async (_label, size, third, fourth) => {
      const error = await refusal(reader, signature(third, fourth, size));
      expect(error).toMatchObject({
        details: { failure_kind: "malformed", format: reader.format },
      });
      expect(error.details).not.toHaveProperty("required_bytes");
    },
  );

  it("keeps a file cut inside the ZIP signature at the four-byte signature", async () => {
    await expect(
      refusal(reader, Buffer.from([0x50, 0x4b, 3])),
    ).resolves.toMatchObject(
      truncated(reader, "ends inside its four-byte ZIP signature", 3, 4),
    );
  });

  it("still inspects the smallest complete archive, a lone 22-byte EOCD record", async () => {
    const result = await inspect(reader, signature(5, 6, 22));
    expect(result.ok).toBe(true);
  });

  it("keeps a 30-byte local header without a central directory malformed", async () => {
    const error = await refusal(reader, signature(3, 4, 30));
    expect(error).toMatchObject({
      details: { failure_kind: "malformed", format: reader.format },
    });
    expect(error.details).not.toHaveProperty("required_bytes");
  });

  it("keeps a short file with a near-miss signature unrecognized", async () => {
    await expect(refusal(reader, signature(3, 5, 12))).resolves.toMatchObject({
      details: { failure_kind: "unrecognized", format: reader.format },
    });
  });
});
