import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { writeFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

import { AsarArtifactReader } from "./AsarArtifactReader.js";
import * as asarHeader from "../resources/AsarHeader.js";
import { asarHeaderBytes } from "../../tests/fixtures/asarHeader.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

it.each(["close", "cancel"] as const)(
  "does not complete an ASAR inventory after %s while paused",
  async (interruption) => {
    const root = await createTestTempDirectory("rea-asar-paused-");
    const path = join(root, "app.asar");
    await writeFile(
      path,
      asarHeaderBytes('{"files":{"x":{"size":0,"offset":"0"}}}'),
    );
    const reader = closedAfterTest(new AsarArtifactReader(path));
    const controller = new AbortController();
    const entries = reader.entries(controller.signal)[Symbol.asyncIterator]();
    expect((await entries.next()).done).toBe(false);
    if (interruption === "close") await reader.close();
    else controller.abort();
    await expect(entries.next()).rejects.toMatchObject({
      reason: interruption === "close" ? "unavailable" : "cancelled",
    });
  },
);

it("rejects malformed UTF-8 instead of inventing a replacement-character member identity", async () => {
  const root = await createTestTempDirectory("rea-asar-identity-");
  const path = join(root, "app.asar");
  const reader = closedAfterTest(new AsarArtifactReader(path));
  const bytes = asarHeaderBytes('{"files":{"x":{"size":0,"offset":"0"}}}');
  bytes[bytes.indexOf(Buffer.from('"x"')) + 1] = 0xff;
  await writeFile(path, bytes);
  await expect(collectEntries(reader)).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringContaining("UTF-8"),
  });
});

it.each(["�", "é", "日本語", "\uFEFFname"])(
  "preserves valid UTF-8 member identity %j and reads its bytes through padded framing",
  async (name) => {
    const root = await createTestTempDirectory("rea-asar-identity-");
    const path = join(root, "app.asar");
    const reader = closedAfterTest(new AsarArtifactReader(path));
    const content = Buffer.from("member bytes");
    await writeFile(
      path,
      Buffer.concat([
        asarHeaderBytes(
          ` \t\r\n${JSON.stringify({ files: { [name]: { size: content.length, offset: "0" } } })} `,
          { padding: Buffer.from([0xff, 0xfe]) },
        ),
        content,
      ]),
    );
    const entries = await collectEntries(reader);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.path).toBe(name);
    const output = await reader.open(entries[0]!);
    expect((await buffer(output)).equals(content)).toBe(true);
  },
);

it.each(['{"files":', '\uFEFF{"files":{}}'])(
  "rejects invalid JSON framing %j as format failure",
  async (json) => {
    const root = await createTestTempDirectory("rea-asar-identity-");
    const path = join(root, "app.asar");
    const reader = closedAfterTest(new AsarArtifactReader(path));
    await writeFile(path, asarHeaderBytes(json));
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "malformed",
    });
  },
);

it("reuses admitted ASAR header extents from root classification without duplicating admitAsarHeader", async () => {
  const root = await createTestTempDirectory("rea-asar-admitted-extents-");
  const path = join(root, "app.asar");
  const content = Buffer.from("hello-asar");
  await writeFile(
    path,
    Buffer.concat([
      asarHeaderBytes(
        JSON.stringify({
          files: { "a.txt": { size: content.length, offset: "0" } },
        }),
      ),
      content,
    ]),
  );
  const admitSpy = vi.spyOn(asarHeader, "admitAsarHeader");
  try {
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("asar");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "a.txt"),
    ).toBeDefined();
    expect(admitSpy).not.toHaveBeenCalled();
  } finally {
    admitSpy.mockRestore();
  }
});
