import { createHash } from "node:crypto";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";

import { peResourceFixture } from "../domain/pe/peResources.fixture.js";
import { peOverlayImage } from "../native/pe/PeOverlay.fixture.js";

export interface FixtureMember {
  readonly name: string;
  readonly data: Uint8Array | string;
  readonly stored?: boolean;
  readonly password?: string;
}

export const zipOf = async (
  members: readonly FixtureMember[],
): Promise<Buffer> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const member of members)
    await writer.add(
      member.name,
      new Uint8ArrayReader(
        typeof member.data === "string"
          ? new TextEncoder().encode(member.data)
          : member.data,
      ),
      {
        level: member.stored === true ? 0 : 6,
        ...(member.password === undefined
          ? {}
          : { password: member.password, zipCrypto: true }),
      },
    );
  return Buffer.from(await writer.close());
};

export const sha1Hex = (bytes: Uint8Array): string =>
  createHash("sha1").update(bytes).digest("hex");

export const nuspec = (
  id: string,
  version: string,
) => `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
  <metadata>
    <id>${id}</id>
    <version>${version}</version>
    <authors>Fixture Author</authors>
    <description>Synthetic Squirrel package</description>
  </metadata>
</package>
`;

export const squirrelFullPackage = (
  options: {
    readonly id?: string;
    readonly version?: string;
    readonly electron?: "asar" | "directory" | "none";
    readonly appRoot?: string;
  } = {},
): Promise<Buffer> => {
  const id = options.id ?? "DemoApp";
  const root = options.appRoot ?? "lib/net45/";
  const electron = options.electron ?? "asar";
  return zipOf([
    { name: `${id}.nuspec`, data: nuspec(id, options.version ?? "1.2.3") },
    { name: `${root}DemoApp.exe`, data: "MZ synthetic app stub" },
    { name: `${root}ffmpeg.dll`, data: "synthetic library" },
    ...(electron === "asar"
      ? [{ name: `${root}resources/app.asar`, data: "synthetic asar bytes" }]
      : electron === "directory"
        ? [
            {
              name: `${root}resources/app/package.json`,
              data: '{"name":"demo","main":"main.js"}',
            },
            { name: `${root}resources/app/main.js`, data: "void 0;\n" },
          ]
        : []),
  ]);
};

export const squirrelDeltaPackage = (): Promise<Buffer> =>
  zipOf([
    { name: "DemoApp.nuspec", data: nuspec("DemoApp", "1.2.4") },
    { name: "lib/net45/DemoApp.exe.bsdiff", data: "BSDIFF40 synthetic" },
    {
      name: "lib/net45/DemoApp.exe.shasum",
      data: "0".repeat(40) + " DemoApp.exe 21",
    },
    { name: "lib/net45/ffmpeg.dll.diff", data: "" },
    {
      name: "lib/net45/ffmpeg.dll.shasum",
      data: "1".repeat(40) + " ffmpeg.dll 17",
    },
  ]);

export const releasesText = (
  entries: readonly {
    readonly sha1: string;
    readonly filename: string;
    readonly size: number;
    readonly suffix?: string;
  }[],
): string =>
  entries
    .map(
      ({ sha1, filename, size, suffix }) =>
        `${sha1.toUpperCase()} ${filename} ${String(size)}${suffix ?? ""}`,
    )
    .join("\r\n");

const PE_OFFSET = 0x80;

const setupResourceFixture = (bundle: Buffer, plus = false) => {
  const fixture = peResourceFixture(
    plus,
    [{ type: "DATA", name: 131, language: 1033, payload: bundle }],
    bundle.length + 4096,
  );
  const optional = PE_OFFSET + 24;
  fixture.bytes.writeUInt32LE(0x1000, optional + 32);
  fixture.bytes.writeUInt32LE(0x200, optional + 36);
  return fixture;
};

export const squirrelSetupImage = (bundle: Buffer, plus = false): Buffer =>
  setupResourceFixture(bundle, plus).bytes;

export const setupImageWithUnreadResources = (
  bundle: Buffer,
  appended: Buffer,
  damage: "root address" | "root rows" | "DATA branch",
): Buffer => {
  const { bytes, directoryAt, directoryOffsets } = setupResourceFixture(bundle);
  const [root] = directoryOffsets;
  if (root === undefined) throw new Error("Missing resource root directory");
  if (damage === "root address") bytes.writeUInt32LE(0x7fff_0000, directoryAt);
  else if (damage === "root rows") bytes.writeUInt16LE(0xffff, root + 14);
  else bytes.writeUInt32LE(0xffff_fff0, root + 16 + 4);
  return Buffer.concat([bytes, appended]);
};

export const setupImagesWithUnreadPayload = (bundle: Buffer) => {
  const languages = peResourceFixture(
    false,
    [1033, 1041].map((language) => ({
      type: "DATA",
      name: 131,
      language,
      payload: bundle,
    })),
    bundle.length * 2 + 4096,
  ).bytes;
  languages.writeUInt32LE(0x1000, PE_OFFSET + 24 + 32);
  languages.writeUInt32LE(0x200, PE_OFFSET + 24 + 36);
  const unlocatedOverlay = squirrelSetupImage(bundle);
  unlocatedOverlay.writeUInt32LE(
    unlocatedOverlay.length + 1,
    PE_OFFSET + 24 + 60,
  );
  return {
    languages,
    overlay: Buffer.concat([squirrelSetupImage(bundle), bundle]),
    unlocatedOverlay,
  };
};

export const appendedPackageImage = (pkg: Buffer): Buffer =>
  peOverlayImage({ trailing: pkg });

export const squirrelBundle = async (
  options: {
    readonly fullPackage?: Buffer;
    readonly packageName?: string;
    readonly releases?: (pkg: Buffer) => string;
  } = {},
): Promise<{ readonly bundle: Buffer; readonly fullPackage: Buffer }> => {
  const fullPackage = options.fullPackage ?? (await squirrelFullPackage());
  const packageName = options.packageName ?? "DemoApp-1.2.3-full.nupkg";
  const releases =
    options.releases?.(fullPackage) ??
    releasesText([
      {
        sha1: sha1Hex(fullPackage),
        filename: packageName,
        size: fullPackage.length,
      },
    ]);
  const bundle = await zipOf([
    { name: "Update.exe", data: "MZ synthetic Update.exe" },
    { name: "RELEASES", data: releases },
    { name: packageName, data: fullPackage, stored: true },
  ]);
  return { bundle, fullPackage };
};
