import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { describe, expect } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";

// The macOS VST3 layout: a loadable bundle whose program file the
// Info.plist names, not the bundle's file name.
const infoPlist =
  '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Engine</string><key>CFBundlePackageType</key><string>BNDL</string></dict></plist>';

describe.skipIf(process.platform !== "darwin")(
  "macOS audio plug-in bundle directories",
  () => {
    cliTest(
      "open a VST3 bundle through its Info.plist in the CLI and MCP",
      async ({ cli }) => {
        const root = await createTestTempDirectory("rea-audio-plugin-");
        const bundle = join(root, "Synth.vst3");
        const programs = join(bundle, "Contents", "MacOS");
        await mkdir(programs, { recursive: true });
        await writeFile(join(bundle, "Contents", "Info.plist"), infoPlist);
        await copyFile("/usr/bin/true", join(programs, "Engine"));
        const canonicalBundle = await realpath(bundle);
        const executable = join(canonicalBundle, "Contents", "MacOS", "Engine");
        const original = await readFile(executable);
        const provenance = {
          canonical_path: canonicalBundle,
          layout: "contents",
          info_plist_path: join(bundle, "Contents", "Info.plist"),
          info_plist_sha256: createHash("sha256")
            .update(infoPlist)
            .digest("hex"),
          declared_executable: "Engine",
        };

        const environment = { HOME: root, REA_LOG_LEVEL: "silent" };
        const inspect = async (command: string, path: string) => {
          const result = await cli.run({
            arguments: [command, path, "--json"],
            environment,
          });
          expect(result.exitCode, result.stdout + result.stderr).toBe(0);
          return parseEvidence(result.json);
        };
        for (const command of ["inspect-macho", "inspect-signature"]) {
          const selected = await inspect(command, bundle);
          expect(selected.caller_input_path).toBe(bundle);
          expect(selected.subject).toEqual(
            (await inspect(command, executable)).subject,
          );
          expect(selected.subject?.local_path).toBe(executable);
          expect(selected.normalized_result).toHaveProperty(
            "bundle_provenance",
            provenance,
          );
        }

        const { call } = await connectLocalToolsMcp(environment);
        await callOk(call, "open_binary", { path: bundle });
        const inspected = await call("inspect_macho", {});
        expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
        const evidence = parseEvidence(inspected.structuredContent);
        expect(evidence.subject?.local_path).toBe(executable);
        expect(evidence.normalized_result).toHaveProperty(
          "bundle_provenance",
          provenance,
        );

        // Resource-only inspection reads the same declared layout.
        const resources = await callOk(call, "open_bundle_resources", {
          path: bundle,
        });
        expect(
          toolContract("open_bundle_resources").outputSchema.parse(
            resources.structuredContent,
          ),
        ).toMatchObject({
          result: {
            canonical_path: canonicalBundle,
            info_plist_path: join(canonicalBundle, "Contents", "Info.plist"),
            layout: "contents",
          },
        });
        expect((await readFile(executable)).equals(original)).toBe(true);
      },
    );
  },
);
