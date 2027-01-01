import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  fatImage,
  machoImage,
} from "../../src/artifacts/apple/MachoImage.fixture.js";
import { createAppleIpsService } from "../../src/composition/binaryDiagnostics/appleIps.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { appleIpsSchema } from "../../src/domain/native/appleIps.js";
import { appleIpsBytes } from "../fixtures/binaryDiagnostics/appleIps.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { closedAfterTest } from "../support/closedAfterTest.js";

const armImage = (subtype: number, withUuid = true): Uint8Array => {
  const text = Buffer.alloc(56);
  text.writeUInt32LE(1, 0);
  text.writeUInt32LE(text.length, 4);
  text.write("__TEXT", 8);
  text.writeUInt32LE(0x1000, 24);
  text.writeUInt32LE(0x4000, 28);
  const uuid = Buffer.alloc(24, 0xaa);
  uuid.writeUInt32LE(0x1b, 0);
  uuid.writeUInt32LE(uuid.length, 4);
  return machoImage({
    cpu: { type: 12, subtype },
    wide: false,
    commands: withUuid ? [text, uuid] : [text],
  });
};

const inspectJoin = async (arch: string, image: Uint8Array) => {
  const root = await createTestTempDirectory("rea-ips-arm-identity-");
  const path = join(root, "report.ips");
  const joinPath = join(root, "image.bin");
  await writeFile(path, appleIpsBytes({ arch, base: 0x8000 }));
  await writeFile(joinPath, image);
  const result = await closedAfterTest(createAppleIpsService()).inspect({
    path,
    join_path: joinPath,
  });
  if (!result.ok) throw result.error;
  const report = appleIpsSchema.parse(result.value.normalized_result);
  if (report.join?.status !== "selected") throw new Error("Missing join");
  return { images: report.images, join: report.join };
};

it.each([
  { arch: "armv7", subtype: 9, outcome: "joined" },
  { arch: "armv7s", subtype: 11, outcome: "joined" },
  { arch: "armv7", subtype: 0x80000009, outcome: "joined" },
  { arch: "armv7s", subtype: 0x8000000b, outcome: "joined" },
  { arch: "arm", subtype: 0, outcome: "joined" },
  { arch: "armv7", subtype: 11, outcome: "mismatch" },
  { arch: "armv7s", subtype: 9, outcome: "mismatch" },
  { arch: "arm", subtype: 9, outcome: "joined" },
  { arch: "arm", subtype: 6, outcome: "joined" },
  { arch: "arm", subtype: 99, outcome: "unknown" },
  { arch: "armv7", subtype: 99, outcome: "unknown" },
  { arch: "x86_64", subtype: 99, outcome: "mismatch" },
])(
  "joins IPS $arch with ARM subtype $subtype only on established identity ($outcome)",
  async ({ arch, subtype, outcome }) => {
    const report = await inspectJoin(arch, armImage(subtype));
    expect(report.images[0]?.arch).toBe(arch);
    expect(report.join.slices[0]).toMatchObject({
      arch: "arm",
      cpu_type: "0xc",
      cpu_subtype: `0x${subtype.toString(16)}`,
    });
    expect(report.join.image_matches).toHaveLength(
      outcome === "joined" ? 1 : 0,
    );
    expect(report.join.frames[0]).toMatchObject(
      outcome === "joined"
        ? {
            status: "joined",
            static_address: { decimal: "4920", hex: "0x1338" },
          }
        : { status: "unjoined", static_address: null },
    );
    if (outcome !== "joined")
      expect(report.join.limitations.join(" ")).toContain(
        outcome === "unknown" ? "architecture is unknown" : "does not match",
      );
  },
);

it.each([11, 99])(
  "keeps UUID-less ARM subtype %s relevant unless its identity rules out a match",
  async (subtype) => {
    const report = await inspectJoin(
      "armv7",
      fatImage([
        { cpu: { type: 12, subtype: 9 }, bytes: armImage(9) },
        { cpu: { type: 12, subtype }, bytes: armImage(subtype, false) },
      ]),
    );
    expect(report.join.slices).toHaveLength(2);
    expect(report.join.slices[1]?.uuid).toBeNull();
    expect(report.join.image_matches).toHaveLength(subtype === 11 ? 1 : 0);
    expect(report.join.frames[0]?.status).toBe(
      subtype === 11 ? "joined" : "unjoined",
    );
    if (subtype === 99)
      expect(report.join.limitations.join(" ")).toContain("UUID is unknown");
  },
);

cliTest(
  "records the caller's spelling of the report and the joined image",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ips-join-spelling-");
    await writeFile(
      join(root, "report.ips"),
      appleIpsBytes({ arch: "armv7", base: 0x8000 }),
    );
    await writeFile(join(root, "image.bin"), armImage(9));
    const joined = await cli.run({
      cwd: root,
      arguments: [
        "inspect-apple-ips",
        "./report.ips",
        "--join-path",
        "./image.bin",
        "--json",
      ],
    });
    expect(joined.exitCode, joined.stderr).toBe(0);
    const evidence = parseEvidence(joined.json);
    expect(evidence.caller_input_path).toBe("./report.ips");
    expect(evidence.caller_input_paths).toEqual({ join_path: "./image.bin" });
    expect(evidence.normalized_result).toMatchObject({
      join: {
        slices: [{ arch: "arm", cpu_type: "0xc", cpu_subtype: "0x9" }],
        frames: [
          { status: "joined", static_address: { hex: "0x1338" } },
          ...Array.from({ length: 4 }, () => ({ status: "joined" })),
        ],
      },
    });
    const alone = await cli.run({
      cwd: root,
      arguments: ["inspect-apple-ips", "./report.ips", "--json"],
    });
    expect(alone.exitCode, alone.stderr).toBe(0);
    expect(parseEvidence(alone.json).caller_input_paths).toBeUndefined();
  },
);
