import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import {
  inventoryArtifact,
  scanCanonicalArtifactInventory,
} from "../../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../tests/fixtures/temporaryDirectory.js";
import {
  signedUdifImage,
  unsignedUdifImage,
  withTicketSlot,
} from "../../domain/apple/udifImage.fixture.js";
import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const staple = (
  inventory: Pick<ArtifactInventorySnapshot, "occurrences" | "limitations">,
) => ({
  metadata: inventory.occurrences.find(
    ({ logical_path }) => logical_path === ".",
  )?.format_metadata,
  limitations: inventory.limitations.filter((text) =>
    text.includes("notarization ticket"),
  ),
});
const NONEMPTY = expect.stringMatching(/\S/u);
const report = (kind: string, stapled_ticket: object) => ({
  metadata: { kind, stapled_ticket },
  limitations: [NONEMPTY],
});
const stapled = (kind: string, location: object, ticket: Buffer) =>
  report(kind, {
    status: "stapled",
    ...location,
    length: ticket.length,
    sha256: sha256Hex(ticket),
  });
const unknown = (kind: string, location?: string) =>
  report(kind, {
    status: "unknown",
    reason:
      location === undefined ? NONEMPTY : expect.stringContaining(location),
  });
const notStapled = (kind: string) => report(kind, { status: "not-stapled" });

const TICKET_PATH = "Contents/CodeResources";
const ticket = Buffer.from("s8ch-synthetic-ticket");

const createApp = async (name = "Fixture.app"): Promise<string> => {
  const app = join(await createTestTempDirectory("rea-ticket-app-"), name);
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await writeFile(join(app, "Contents", "Info.plist"), "<plist/>");
  return app;
};
const appStaple = async (app: string) => staple(await inventoryArtifact(app));
const dmgStaple = async (image: Buffer) => {
  const path = await createTestTempFile("rea-ticket-dmg-", "image.dmg", image);
  return staple(
    await scanCanonicalArtifactInventory(path, {}, () => undefined),
  );
};

it("reports an app without a ticket and an unfinished walk", async () => {
  const app = await createApp();
  const inventory = await inventoryArtifact(app);
  expect(staple(inventory)).toEqual(notStapled("macos-app"));
  expect(inventory.coverage.status).toBe("complete");
  const acquisitionLimits = { maximumEntries: 1, maximumBytes: 1024 };
  expect(staple(await inventoryArtifact(app, { acquisitionLimits }))).toEqual(
    unknown("macos-app"),
  );
});

it.each([TICKET_PATH, "Contents/coderesources"])(
  "reports an app's ticket at %s",
  async (path) => {
    const app = await createApp();
    await writeFile(join(app, path), ticket);
    expect(await appStaple(app)).toEqual(
      stapled("macos-app", { path }, ticket),
    );
  },
);

it.each([
  ["one other slot", 1, ticket],
  ["an index and a ticket over 64 KiB", 8_200, Buffer.alloc(80_000, "s8ch")],
])("reports a disk image's ticket beside %s", async (_name, slots, content) => {
  const image = withTicketSlot(signedUdifImage(slots), content);
  const offset = image.length - 512 - content.length;
  expect(await dmgStaple(image)).toEqual(
    stapled("macos-dmg", { offset }, content),
  );
});

it.each(["", "s8c", "S8CH-ticket", "<plist/>"])(
  "does not call %j a ticket in an app or a disk image",
  async (text) => {
    const app = await createApp();
    await writeFile(join(app, TICKET_PATH), text);
    expect(await appStaple(app)).toEqual(unknown("macos-app", TICKET_PATH));
    const image = withTicketSlot(signedUdifImage(), Buffer.from(text));
    const offset = image.length - 512 - text.length;
    expect(await dmgStaple(image)).toEqual(
      unknown("macos-dmg", String(offset)),
    );
  },
);

it("reports no ticket state without the macOS app name and layout", async () => {
  const plain = await createApp("Fixture");
  const shallow = await createApp();
  await rename(join(shallow, "Contents"), join(shallow, "Payload"));
  for (const root of [plain, shallow])
    expect(await appStaple(root)).toEqual({
      metadata: undefined,
      limitations: [],
    });
});

it.skipIf(process.platform === "win32")(
  "follows the selected app name but no symlink inside the app",
  async () => {
    const app = await createApp("Fixture");
    await symlink(app, `${app}.app`);
    await symlink("_CodeSignature/CodeResources", join(app, TICKET_PATH));
    expect(await appStaple(`${app}.app`)).toEqual(
      unknown("macos-app", TICKET_PATH),
    );
    const linked = await createApp();
    await rename(join(linked, "Contents"), join(linked, "Real"));
    await symlink("Real", join(linked, "Contents"));
    await writeFile(join(linked, "Real", "CodeResources"), ticket);
    expect(await appStaple(linked)).toEqual(unknown("macos-app", "Contents"));
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "separates an unread ticket location from an unread sibling",
  async () => {
    for (const denied of [TICKET_PATH, "Contents", "Contents/MacOS"]) {
      const app = await createApp();
      if (denied === TICKET_PATH) await writeFile(join(app, denied), ticket);
      await chmod(join(app, denied), 0o000);
      onTestFinished(() => chmod(join(app, denied), 0o700));
      expect(await appStaple(app)).toEqual(
        denied === "Contents/MacOS"
          ? notStapled("macos-app")
          : unknown("macos-app", denied),
      );
    }
  },
);

it("separates an image without a ticket from one without a UDIF trailer", async () => {
  for (const image of [unsignedUdifImage(), signedUdifImage()])
    expect(await dmgStaple(image)).toEqual(notStapled("macos-dmg"));
  const raw = Buffer.alloc(2048);
  raw.write("H+", 1024, "latin1");
  raw.writeUInt16BE(4, 1026);
  expect(await dmgStaple(raw)).toEqual(unknown("macos-dmg"));
});

const signature = 1024;
const blob = signature + 36;
const trailer = blob + 8 + ticket.length;
it.each([
  ["another trailer version", trailer + 4, 3],
  ["a bad signature offset", trailer + 296, 0xffff_ffff],
  ["a bad signature length", trailer + 308, 12],
  ["another SuperBlob magic", signature, 0xfade0cc1],
  ["a short SuperBlob length", signature + 4, 64],
  ["a slot count past the end", signature + 8, 0xffff_ffff],
  ["a slot count that hides the ticket", signature + 8, 1],
  ["a ticket offset inside the index", signature + 24, 12],
  ["a ticket offset past the end", signature + 24, 0xffff_ffff],
  ["another ticket blob magic", blob, 0xfade0c01],
  ["a ticket length below its header", blob + 4, 7],
  ["a ticket length past the end", blob + 4, 1024],
])("keeps a disk image with %s unknown", async (_name, at, value) => {
  const image = withTicketSlot(signedUdifImage(), ticket);
  image.writeUInt32BE(value, at);
  expect(await dmgStaple(image)).toEqual(unknown("macos-dmg"));
});
