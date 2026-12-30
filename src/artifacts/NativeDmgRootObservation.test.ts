import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "plist";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  NativeDmgArtifactReader,
  type NativeDmgHost,
} from "./NativeDmgArtifactReader.js";
import {
  ArtifactResourceScope,
  translateArtifactFailure,
} from "../resources/index.js";
import { scanCanonicalWithMemberAccessInScope } from "./inventory/scanCanonical.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";

it.each(["same", "other", "missing-path", "no-path", "empty-group"] as const)(
  "retains DMG root facts and limits existing-attachment guidance to a resolved image path: %s",
  async (listed) => {
    const root = await createTestTempDirectory("rea-dmg-unavailable-root-");
    const path = join(root, "image.dmg");
    const bytes = Buffer.alloc(1024);
    bytes.write("koly", bytes.length - 512, "ascii");
    await writeFile(path, bytes);
    const other = join(root, "other.dmg");
    await writeFile(other, bytes);
    const calls: string[] = [];
    const host: NativeDmgHost = {
      run: async (args) => {
        calls.push(args[0] ?? "");
        if (args[0] === "verify") return { stdout: "", exitCode: 0 };
        if (args[0] === "info")
          return {
            stdout: build({
              images: [
                {
                  ...(listed === "no-path"
                    ? {}
                    : {
                        "image-path":
                          listed === "same" || listed === "empty-group"
                            ? path
                            : listed === "other"
                              ? other
                              : join(root, "missing.dmg"),
                      }),
                  "system-entities":
                    listed === "empty-group"
                      ? []
                      : [
                          {
                            "dev-entry": "/dev/disk800",
                            "mount-point": join(root, "preexisting"),
                          },
                        ],
                },
              ],
            }),
            exitCode: 0,
          };
        if (args[0] === "attach")
          return {
            stdout: "",
            stderr: "hdiutil: attach failed - Resource busy",
            exitCode: 1,
          };
        throw new Error(`Unexpected command ${String(args[0])}`);
      },
    };
    let failure: unknown;
    try {
      await scanCanonicalArtifactInventory(
        path,
        {},
        () => new NativeDmgArtifactReader(path, {}, host),
      );
    } catch (cause: unknown) {
      failure = cause;
    }
    const projected = projectAnalysisError(
      translateArtifactFailure(
        "inspect_artifact",
        "/selected/artifact",
        failure,
      ),
    );
    expect(projected).toMatchObject({
      category: "unavailable",
      details: {
        partial_observation: {
          kind: "artifact-inventory",
          inventory: {
            manifest: {
              root_sha256: createHash("sha256").update(bytes).digest("hex"),
              root_format: "dmg",
            },
            coverage: { status: "unknown" },
            occurrences: [
              {
                logical_path: ".",
                format_metadata: { stapled_ticket: { status: "unknown" } },
              },
            ],
            provenance: [
              { arguments: ["verify", path], exit_code: 0 },
              {
                arguments: expect.arrayContaining([
                  "attach",
                  "-readonly",
                  "-nobrowse",
                  path,
                ]),
                exit_code: 1,
              },
            ],
          },
        },
      },
    });
    if (listed === "same") {
      expect(projected.message).toMatch(
        /hdiutil.*existing attachment.*owner.*release.*retry.*does not borrow or detach/iu,
      );
      expect(projected.remediation.action).toBe(projected.message);
    } else {
      expect(projected.message).toMatch(
        /unavailable.*availability reason.*before retrying/iu,
      );
      expect(projected.message).not.toMatch(/existing attachment|detach/iu);
    }
    expect(calls).not.toContain("detach");
  },
);

it("rejects a scoped DMG mount refusal with root facts instead of completing its consumer", async () => {
  const root = await createTestTempDirectory("rea-dmg-scoped-refusal-");
  const path = join(root, "image.dmg");
  const bytes = Buffer.alloc(1024);
  bytes.write("koly", bytes.length - 512, "ascii");
  await writeFile(path, bytes);
  const commands: string[] = [];
  const host: NativeDmgHost = {
    run: async (args) => {
      commands.push(args[0] ?? "");
      if (args[0] === "verify") return { stdout: "", exitCode: 0 };
      if (args[0] === "info")
        return { stdout: build({ images: [] }), exitCode: 0 };
      if (args[0] === "attach")
        return { stdout: "", stderr: "mount refused", exitCode: 1 };
      throw new Error("Unexpected fixture command");
    },
  };
  const scope = closedAfterTest(new ArtifactResourceScope());
  const consume = vi.fn(async () => "consumed");
  await expect(
    scanCanonicalWithMemberAccessInScope(
      path,
      { resourceScope: scope, retainRootSource: true },
      consume,
      () => new NativeDmgArtifactReader(path, {}, host),
    ),
  ).rejects.toMatchObject({
    reason: "unavailable",
    partialObservation: {
      kind: "artifact-inventory",
      inventory: {
        manifest: {
          root_sha256: createHash("sha256").update(bytes).digest("hex"),
        },
        coverage: { status: "unknown" },
      },
    },
  });
  expect(consume).not.toHaveBeenCalled();
  expect(commands).not.toContain("detach");
  expect(scope.hasPending).toBe(false);

  const plain = join(root, "input.bin");
  await writeFile(plain, "plain root");
  expect(
    await scanCanonicalWithMemberAccessInScope(
      plain,
      { resourceScope: scope, retainRootSource: true },
      consume,
    ),
  ).toBe("consumed");
  expect(consume).toHaveBeenCalledTimes(1);
});
