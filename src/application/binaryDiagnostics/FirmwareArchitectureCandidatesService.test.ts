import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { FirmwareArchitectureCandidatesService } from "./FirmwareArchitectureCandidatesService.js";
import type { FirmwareArchitectureCandidatesPort } from "../../ports/binaryDiagnostics/FirmwareArchitectureCandidatesPort.js";
import { FIRMWARE_ARCHITECTURE_CANDIDATES_PROVIDER } from "../../domain/investigationProviders.js";
import { firmwareArchitectureCandidatesSchema } from "../../domain/firmware/firmwareArchitectureCandidates.js";
import { scanFirmwareArchitectureCandidates } from "../../domain/firmware/firmwareArchitectureScanner.js";
import { ok } from "../../domain/result.js";
import { buildUImage } from "../../../tests/fixtures/uimage.js";

it("produces digest-bound Evidence with file-offset locations and partial scan coverage", async () => {
  const uimage = buildUImage({
    arch: 22,
    compression: 1,
    loadAddress: 0x40080000,
    entryPoint: 0x40080000,
    payload: Buffer.alloc(256, 0xaa),
  });
  const fullBytes = Buffer.concat([uimage, Buffer.alloc(512, 0xff)]);

  const digest = createHash("sha256").update(fullBytes).digest("hex");
  const port: FirmwareArchitectureCandidatesPort = {
    identity: FIRMWARE_ARCHITECTURE_CANDIDATES_PROVIDER,
    inspect: async (input) =>
      ok(
        await scanFirmwareArchitectureCandidates({
          artifact: {
            path: input.path,
            sha256: digest,
            bytes: fullBytes.length,
          },
          prefixBytes: fullBytes.subarray(0, input.max_scan_bytes),
        }),
      ),
  };

  const service = new FirmwareArchitectureCandidatesService(port);
  const result = await service.inspect({
    path: "/artifacts/uimage-padded.bin",
    max_scan_bytes: 128,
  });
  if (!result.ok) throw result.error;
  expect(result.value.subject.identity).toMatchObject({
    kind: "file",
    sha256: digest,
  });

  expect(result.value.operation).toBe(
    "inspect_firmware_architecture_candidates",
  );
  expect(result.value.parameters).toEqual({
    path: "/artifacts/uimage-padded.bin",
    max_scan_bytes: 128,
  });
  expect(result.value.confidence).toBe("derived");
  const parsed = firmwareArchitectureCandidatesSchema.parse(
    result.value.normalized_result,
  );
  expect(parsed.coverage.status).toBe("partial");
  expect(parsed.coverage.examined_bytes).toBe(128);
  expect(parsed.candidates[0]?.cpu_family).toBe("arm64");
  expect(result.value.locations).toContainEqual({
    kind: "file-offset-range",
    start: 0,
    end: 64,
  });
});
