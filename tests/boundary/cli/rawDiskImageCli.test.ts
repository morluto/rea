import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect } from "vitest";
import { z } from "zod";

import { withTicketSlot } from "../../../src/domain/apple/udifImage.fixture.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { sha256Hex } from "../../../src/kernel/sha256Hex.js";
import { execFileOutput } from "../../../src/process/ExecFileOutput.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { readArtifactInspection } from "../../support/cli/artifactInspection.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const envelope = z.object({ ok: z.literal(true), data: z.unknown() });

const hdiutil = (...arguments_: string[]) =>
  execFileOutput("/usr/bin/hdiutil", arguments_);
const codesign = (...arguments_: string[]) =>
  execFileOutput("/usr/bin/codesign", arguments_);

describe.skipIf(process.platform !== "darwin")(
  "raw disk image CLI with system hdiutil",
  () => {
    cliTest(
      "inventories a detached checksum-free UDRW image and its UDZO conversion",
      async ({ cli }) => {
        const root = await realpath(
          await createTestTempDirectory("rea-raw-dmg-cli-"),
        );
        const source = join(root, "source");
        await mkdir(source);
        await writeFile(join(source, "hello.txt"), "raw verifier fixture\n");
        const raw = join(root, "raw.dmg");
        const compressed = join(root, "compressed.dmg");
        await hdiutil(
          "create",
          "-quiet",
          "-volname",
          "RawFixture",
          "-srcfolder",
          source,
          "-format",
          "UDRW",
          "-fs",
          "HFS+",
          raw,
        );
        await hdiutil(
          "convert",
          "-quiet",
          raw,
          "-format",
          "UDZO",
          "-o",
          compressed,
        );

        const inspect = async (path: string) => {
          const result = await cli.run({
            arguments: ["inspect-artifact", path, "--json", "--full-output"],
            environment: { REA_LOG_LEVEL: "silent" },
          });
          expect(result.exitCode, result.stdout + result.stderr).toBe(0);
          const inspected = artifactInspectionResultSchema.parse(
            parseEvidence(envelope.parse(result.json).data).normalized_result,
          );
          const inventory = inspected.substeps[0]?.evidence.normalized_result;
          if (inventory === undefined)
            throw new Error("Expected inventory Evidence");
          expect(inventory.manifest.root_format).toBe("dmg");
          expect(inventory.coverage).toEqual({
            scope: "container-entries",
            status: "complete",
          });
          expect(
            inventory.occurrences.map(({ logical_path }) => logical_path),
          ).toContain(`${path.slice(root.length + 1)}/RawFixture/hello.txt`);
          return inventory;
        };

        const rawInventory = await inspect(raw);
        expect(
          rawInventory.provenance.map(
            ({ arguments: [operation], exit_code }) => [operation, exit_code],
          ),
        ).toEqual([
          ["verify", 1],
          ["attach", 0],
        ]);
        expect(rawInventory.limitations).toContainEqual(
          expect.stringMatching(
            /no stored checksum .* integrity was not verified/u,
          ),
        );

        const compressedInventory = await inspect(compressed);
        expect(
          compressedInventory.provenance.map(
            ({ arguments: [operation], exit_code }) => [operation, exit_code],
          ),
        ).toEqual([
          ["verify", 0],
          ["attach", 0],
        ]);
        expect(compressedInventory.limitations).not.toContainEqual(
          expect.stringMatching(/no stored checksum/u),
        );

        const attached = await hdiutil("info");
        expect(attached.stdout).not.toContain(raw);
        expect(attached.stdout).not.toContain(compressed);
      },
    );

    cliTest(
      "reports the ticket that codesign finds in a signed image",
      async ({ cli }) => {
        const root = await createTestTempDirectory("rea-ticket-dmg-cli-");
        const source = join(root, "source");
        const image = join(root, "image.dmg");
        await mkdir(source);
        await hdiutil("create", "-quiet", "-srcfolder", source, image);
        await codesign("-s", "-", image);
        const ticket = Buffer.from("s8ch-synthetic-ticket");
        const stapled = withTicketSlot(await readFile(image), ticket);
        await writeFile(image, stapled);
        const { stderr } = await codesign("-d", "-vvv", image);
        expect(stderr).toContain("Notarization Ticket=stapled");
        const { graph } = readArtifactInspection(
          await cli.run({ arguments: ["inspect-artifact", image, "--json"] }),
        );
        expect(graph.coverage.status).toBe("complete");
        expect(
          graph.occurrences.find(({ logical_path }) => logical_path === ".")
            ?.format_metadata,
        ).toEqual({
          kind: "macos-dmg",
          stapled_ticket: {
            status: "stapled",
            offset: stapled.indexOf(ticket),
            length: ticket.length,
            sha256: sha256Hex(ticket),
          },
        });
      },
    );

    cliTest(
      "refuses a DMG-named blob without disk image structure",
      async ({ cli }) => {
        const root = await createTestTempDirectory("rea-raw-dmg-cli-blob-");
        const blob = join(root, "blob.dmg");
        await writeFile(blob, Buffer.alloc(1024 * 1024));
        const result = await cli.run({
          arguments: ["inspect-artifact", blob, "--json"],
          environment: { REA_LOG_LEVEL: "silent" },
        });
        expect(result.exitCode).not.toBe(0);
        expect(result.json).toMatchObject({
          code: "target_unavailable",
          details: { constraint: "file_format_rejected" },
        });
      },
    );
  },
);
