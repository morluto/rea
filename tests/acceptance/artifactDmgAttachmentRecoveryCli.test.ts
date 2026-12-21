import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";

import {
  createNativeDmgSystemHost,
  NativeDmgArtifactReader,
} from "../../src/artifacts/NativeDmgArtifactReader.js";
import { parseNativeDmgInfo } from "../../src/artifacts/NativeDmgOwnership.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest.skipIf(process.platform !== "darwin")(
  "DMG recovery preserves the caller's real attachment and succeeds after its owner releases it",
  async ({ cli, processes }) => {
    const root = await createTestTempDirectory("rea-dmg-attachment-recovery-");
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(join(source, "fixture.txt"), "caller-owned image\n");
    const image = join(root, "fixture.dmg");
    const created = await processes.run("/usr/bin/hdiutil", [
      "create",
      "-quiet",
      "-srcfolder",
      source,
      "-volname",
      "ReaRecoveryFixture",
      "-size",
      "20m",
      "-format",
      "UDZO",
      image,
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    const digest = createHash("sha256")
      .update(await readFile(image))
      .digest("hex");
    const resolvedImage = await realpath(image);
    let mountRoot: string | undefined;
    const attachedImages = async () => {
      const info = await processes.run("/usr/bin/hdiutil", ["info", "-plist"]);
      expect(info.exitCode, info.stderr).toBe(0);
      return parseNativeDmgInfo(info.stdout).images;
    };
    type AttachedImages = Awaited<ReturnType<typeof attachedImages>>;
    const attachedImagePaths = (images: AttachedImages) =>
      Promise.all(
        images.map((entry) =>
          entry["image-path"] === undefined
            ? undefined
            : realpath(entry["image-path"]).catch(() => undefined),
        ),
      );
    const mountedDevices = (images: AttachedImages) =>
      images
        .flatMap((entry) => entry["system-entities"])
        .filter(
          (entry) =>
            mountRoot !== undefined &&
            entry["mount-point"]?.startsWith(`${mountRoot}${sep}`),
        )
        .map((entry) => entry["dev-entry"])
        .sort();
    const { owner, entries } = await attachFixture(image);
    try {
      expect(entries.some((path) => path.endsWith("/fixture.txt"))).toBe(true);
      const attach = owner
        .provenance()
        .find((command) => command.arguments[0] === "attach");
      if (attach === undefined)
        throw new Error("Fixture attachment was not recorded");
      mountRoot = attach.arguments[attach.arguments.indexOf("-mountroot") + 1];
      expect(mountRoot).toBeDefined();
      const before = await attachedImages();
      const devices = mountedDevices(before);
      expect(devices.length).toBeGreaterThan(0);
      expect(await attachedImagePaths(before)).toContain(resolvedImage);
      const busy = await cli.run({
        freshProcess: true,
        arguments: ["inspect-artifact", image, "--json"],
      });
      expect(busy.exitCode, busy.stdout).toBe(1);
      expect(busy.json).toMatchObject({
        code: "artifact_operation_failed",
        category: "unavailable",
        message: expect.stringMatching(
          /hdiutil.*existing attachment.*owner.*release.*retry.*does not borrow or detach/iu,
        ),
        remediation: {
          action: expect.stringMatching(
            /hdiutil.*existing attachment.*owner.*release.*retry.*does not borrow or detach/iu,
          ),
        },
        details: {
          reason: "unavailable",
          partial_observation: {
            kind: "artifact-inventory",
            inventory: {
              manifest: { root_sha256: digest, root_format: "dmg" },
              coverage: { status: "unknown" },
              occurrences: [{ logical_path: "." }],
              provenance: expect.arrayContaining([
                expect.objectContaining({
                  arguments: expect.arrayContaining(["attach", image]),
                  exit_code: 1,
                }),
              ]),
            },
          },
        },
      });
      expect(mountedDevices(await attachedImages())).toEqual(devices);
    } finally {
      await owner.close();
    }
    expect(mountedDevices(await attachedImages())).toEqual([]);
    const control = await cli.run({
      freshProcess: true,
      arguments: ["inspect-artifact", image, "--json"],
    });
    expect(control.exitCode, control.stdout).toBe(0);
    expect(control.json).toMatchObject({
      normalized_result: {
        substeps: [
          {
            operation: "inventory_artifact",
            evidence: {
              normalized_result: {
                manifest: { root_sha256: digest },
                coverage: { scope: "container-entries", status: "complete" },
                occurrences: expect.arrayContaining([
                  expect.objectContaining({
                    logical_path: expect.stringMatching(
                      /^fixture\.dmg\/[^/]+\/fixture\.txt$/u,
                    ),
                    entry_kind: "file",
                    hash_status: "verified",
                  }),
                ]),
              },
            },
          },
        ],
      },
    });
    expect(await attachedImagePaths(await attachedImages())).not.toContain(
      resolvedImage,
    );
  },
);

async function attachFixture(image: string) {
  for (let attempt = 0; ; attempt += 1) {
    const systemHost = createNativeDmgSystemHost(process.env);
    let transientAttach = false;
    const owner = new NativeDmgArtifactReader(image, process.env, {
      ...systemHost,
      async run(arguments_, signal, options) {
        if (
          arguments_.length === 2 &&
          arguments_[0] === "verify" &&
          arguments_[1] === image
        )
          return { exitCode: 0, stdout: "" };
        const result = await systemHost.run(arguments_, signal, options);
        if (arguments_[0] === "attach")
          transientAttach =
            result.exitCode === 1 &&
            result.stdout === "" &&
            result.stderr?.trim() ===
              "hdiutil: attach failed - Resource temporarily unavailable";
        return result;
      },
    });
    try {
      const entries: string[] = [];
      for await (const entry of owner.entries()) entries.push(entry.path);
      return { owner, entries };
    } catch (cause) {
      // Even a failed attach can leave a mount. Require successful cleanup
      // before taking a fresh ownership baseline for the one retry (#23040).
      await owner.close();
      if (attempt !== 0 || !transientAttach) throw cause;
      await delay(500);
    }
  }
}
