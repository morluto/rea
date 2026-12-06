import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { withOwnedRegularFile } from "../filesystem/OwnedRegularFile.js";
import { ArtifactEmbeddedFormatProbes } from "./ArtifactEmbeddedFormatProbes.js";
import { classifyEmbeddedExecutablePackage } from "./inventory/classify.js";
import * as bunLayout from "./bun/BunModuleGraphLayout.js";
import { artifactReaderLimitFailure } from "../resources/index.js";
import {
  fatMachoCarrier,
  kaxPayload,
  kayPerFilePayload,
  machoConstCarrier,
  MACHO_CPUTYPE_ARM64,
  MACHO_CPUTYPE_X64,
  peRdataCarrier,
  tocPayload,
} from "./nuitka/Nuitka.fixture.js";
import { cArchiveExecutable } from "./pyinstaller/CArchive.fixture.js";
import * as dotnetLayout from "./dotnet/DotnetBundle.js";
import { dotnetBundleFixture } from "./dotnet/DotnetBundle.fixture.js";
import { denoMachO } from "./deno/DenoStandalone.fixture.js";
import * as denoLocation from "./deno/DenoStandaloneLocation.js";
import * as pckLocation from "./GodotPckLocation.js";
import { resolveArtifactReaderLimits } from "../domain/artifactReaderLimits.js";
import { nodeSeaElf } from "./nodeSea/NodeSea.fixture.js";
import * as nodeSeaLocation from "./nodeSea/NodeSeaLocation.js";

it("keeps Nuitka version strings unclassified and caches the examined absence", async () => {
  const root = await createTestTempDirectory("rea-nuitka-probe-strings-");
  const path = join(root, "carrier");
  await writeFile(
    path,
    Buffer.from(
      "This program was created with Nuitka version 2.5.1 __compiled__ main",
      "utf8",
    ),
  );
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    expect(Object.hasOwn(probes.completedFacts(), "nuitka")).toBe(false);
    await expect(probes.nuitka()).resolves.toEqual({ status: "absent" });
    expect(probes.completedFacts().nuitka).toEqual({ status: "absent" });
    const resumed = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      probes.completedFacts(),
    );
    await expect(resumed.nuitka()).resolves.toEqual({ status: "absent" });
  });
});

it("discards cached Nuitka facts when Nuitka reader limits change", async () => {
  const root = await createTestTempDirectory("rea-nuitka-probe-limits-");
  const path = join(root, "carrier");
  await writeFile(path, Buffer.from("plain bytes with a Nuitka mention"));
  await withOwnedRegularFile(path, {}, async (source) => {
    const original = new ArtifactEmbeddedFormatProbes(path, source);
    await expect(original.nuitka()).resolves.toEqual({ status: "absent" });
    const lower = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      original.completedFacts(),
      resolveArtifactReaderLimits({ nuitka: { metadata_read_bytes: 1 } }),
    );
    expect(Object.hasOwn(lower.completedFacts(), "nuitka")).toBe(false);
    await expect(lower.nuitka()).resolves.toMatchObject({
      status: "limited",
      limit: "artifact_limits.nuitka.metadata_read_bytes",
    });
    expect(Object.hasOwn(lower.completedFacts(), "nuitka")).toBe(true);
  });
});

it("discloses a Nuitka verdict the file size alone produced without making recognition unknown", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-size-gate-"),
    "carrier",
  );
  await writeFile(
    path,
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, ...new Uint8Array(60)]),
  );
  await withOwnedRegularFile(path, {}, async (source) => {
    // The whole-image size gate stops recognition before a byte is read.
    const limits = resolveArtifactReaderLimits({
      nuitka: { metadata_read_bytes: 32 },
    });
    const gated = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      undefined,
      limits,
    );
    await expect(gated.nuitka()).resolves.toMatchObject({
      status: "limited",
      readBytes: 0,
      claims: [],
    });
    // Disclosed, so an unexamined image is never reported as examined, but
    // it is not a recognition result about this image: it leaves coverage
    // alone.
    expect(gated.recognitionLimitations()).toEqual([]);
    expect(gated.recognitionNotes()).toEqual([
      expect.stringMatching(
        /^Nuitka structure recognition remains unknown: .*metadata_read_bytes/u,
      ),
    ]);

    // A recognition that examined bytes and then stopped stays unknown.
    const stopped = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      {
        ...gated.completedFacts(),
        nuitka: {
          status: "limited",
          limit: "artifact_limits.nuitka.metadata_read_bytes",
          message: "scan stopped at the budget after 4096 bytes",
          readBytes: 4096,
          claims: [],
        },
      },
      limits,
    );
    expect(stopped.recognitionLimitations()).toEqual([
      expect.stringMatching(/Nuitka structure recognition remains unknown/iu),
    ]);
    expect(stopped.recognitionNotes()).toEqual([]);
  });
});

it("reports Nuitka recognition past nuitka.expanded_bytes as a stopped observation", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-expanded-"),
    "carrier",
  );
  await writeFile(
    path,
    peRdataCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "big.bin", flags: 0, content: Buffer.alloc(4096) }],
      }),
    ).bytes,
  );
  await withOwnedRegularFile(path, {}, async (source) => {
    // A confirmed carrier whose first frame exceeds the budget is a stopped
    // observation, not a probe refusal: a rejected KAY candidate can hit this
    // without confirming Nuitka, and package selection still owns the choice
    // among the other confirmed formats. A reader that needs to refuse does
    // so on the located facts.
    const stopped = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      undefined,
      resolveArtifactReaderLimits({ nuitka: { expanded_bytes: 100 } }),
    );
    await expect(stopped.nuitka()).resolves.toMatchObject({
      status: "limited",
      limit: "artifact_limits.nuitka.expanded_bytes",
    });
    // Working control: enough budget admits the same carrier.
    const admitted = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      undefined,
      resolveArtifactReaderLimits({ nuitka: { expanded_bytes: 4096 } }),
    );
    await expect(admitted.nuitka()).resolves.toMatchObject({
      status: "located",
    });
  });
});

it("keeps a confirmed PyInstaller package when a rejected Nuitka probe hits expanded_bytes", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-expanded-pack-"),
    "carrier.exe",
  );
  await writeFile(
    path,
    Buffer.concat([
      peRdataCarrier(
        kayPerFilePayload({
          dialect: "posix",
          members: [{ name: "big.bin", flags: 0, content: Buffer.alloc(4096) }],
        }),
      ).bytes,
      appendedCookie(),
    ]),
  );
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      undefined,
      resolveArtifactReaderLimits({ nuitka: { expanded_bytes: 1 } }),
    );
    // The Nuitka candidate cannot be confirmed inside the budget; the
    // confirmed PyInstaller archive still becomes the package instead of a
    // limit failure aborting classification.
    await expect(
      classifyEmbeddedExecutablePackage(probes, "pe"),
    ).resolves.toMatchObject({
      status: "present",
      package: { format: "pyinstaller" },
    });
  });
});

/** Valid PyInstaller v2.1 cookie claiming a 64-byte TOC and no members. */
const appendedCookie = (): Buffer => {
  const cookie = Buffer.alloc(88);
  Buffer.from("4d45490c0b0a0b0e", "hex").copy(cookie, 0);
  cookie.writeUInt32BE(64 + 0 + 88, 8);
  cookie.writeUInt32BE(64, 12);
  cookie.writeUInt32BE(0, 16);
  cookie.writeUInt32BE(0x0309_0000, 20);
  return cookie;
};

const nuitkaPeBytes = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [
        { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
        { name: "lib.so", flags: 0, content: Buffer.from("so") },
      ],
    }),
  ).bytes;

it("caches a located Nuitka verdict across resumed probes", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-located-"),
    "carrier.exe",
  );
  await writeFile(path, nuitkaPeBytes());
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    const probe = await probes.nuitka();
    expect(probe.status).toBe("located");
    expect(probes.completedFacts().nuitka).toBe(probe);
    const resumed = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      probes.completedFacts(),
    );
    await expect(resumed.nuitka()).resolves.toBe(probe);
  });
});

it("admits a located Nuitka payload when no other format claims a range", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-admission-"),
    "carrier.exe",
  );
  await writeFile(path, nuitkaPeBytes());
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    const classified = await classifyEmbeddedExecutablePackage(probes, "pe");
    if (classified === undefined || classified.status !== "present") return;
    expect(classified.package.format).toBe("nuitka");
    if (classified.package.format !== "nuitka") return;
    const structure = classified.package.structure;
    if (structure.layout !== "kax-kay-stream") return;
    expect(structure.magic).toBe("KAX");
    expect(structure.payloadOffset).toBeGreaterThan(0);
    expect(structure.metadataBytesUsed).toBeGreaterThan(0);
  });
});

it("refuses as unsupported when a located payload overlaps a CArchive claim", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-conflict-"),
    "carrier.exe",
  );
  const { bytes, payloadOffset } = peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [
        { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
        { name: "lib.so", flags: 0, content: Buffer.from("so") },
      ],
    }),
    // The section tail widens the located payload claim so the cookie's
    // CArchive range overlaps it without provable nesting; the cookie sits
    // inside the claim, before the section end.
    { after: Buffer.alloc(512) },
  );
  appendedCookie().copy(bytes, bytes.length - 88 - 440);
  await writeFile(path, bytes);
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    await expect(
      classifyEmbeddedExecutablePackage(probes, "pe"),
    ).rejects.toMatchObject({
      reason: "unsupported",
      parseFailure: {
        kind: "unsupported",
        format: "nuitka",
        field: "payload",
        offset: payloadOffset,
        undecodedContent: true,
      },
      // The overlapping claims ride in the detail for people, not as a fact.
      message: expect.stringMatching(
        /^Embedded format ranges overlap without provable nesting: nuitka \(kax-kay-stream, carrier [^)]+\) payload at \d+\.\.\d+ and pyinstaller at \d+\.\.\d+ \(carchive-cookie\)\.$/u,
      ),
    });
  });
});

it("refuses as unsupported when a TOC payload overlaps a CArchive claim", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-toc-conflict-"),
    "carrier.exe",
  );
  const payload = tocPayload({
    entries: [
      {
        name: "hello.bin",
        executable: true,
        content: Buffer.alloc(64, 0x11),
      },
      { name: "lib/zlib.so", content: Buffer.alloc(64, 0x22) },
    ],
  });
  const { bytes, payloadOffset } = peRdataCarrier(payload);
  // The cookie sits inside the accounted TOC payload range, so the two
  // confirmed claims overlap without provable nesting.
  appendedCookie().copy(bytes, payloadOffset + payload.length - 100);
  await writeFile(path, bytes);
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    await expect(
      classifyEmbeddedExecutablePackage(probes, "pe"),
    ).rejects.toMatchObject({
      reason: "unsupported",
      parseFailure: {
        kind: "unsupported",
        format: "nuitka",
        field: "payload",
        offset: payloadOffset,
        undecodedContent: true,
      },
      message: expect.stringContaining("nuitka (toc, carrier "),
    });
  });
});

it("keeps the existing priority for non-overlapping claims", async () => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-probe-priority-"),
    "carrier.exe",
  );
  await writeFile(path, Buffer.concat([nuitkaPeBytes(), appendedCookie()]));
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    await expect(
      classifyEmbeddedExecutablePackage(probes, "pe"),
    ).resolves.toMatchObject({
      status: "present",
      package: { format: "pyinstaller" },
    });
    expect(probes.completedFacts().nuitka).toMatchObject({
      status: "located",
    });
  });
});

it("readmits cached SEA recognition when the accepted policy changes", async () => {
  const path = join(
    await createTestTempDirectory("rea-probe-policy-"),
    "carrier",
  );
  await writeFile(path, nodeSeaElf({ fuse: "set", ownership: "section" }));
  await withOwnedRegularFile(path, {}, async (source) => {
    const original = new ArtifactEmbeddedFormatProbes(path, source);
    const location = await original.nodeSea();
    expect(location).toBeDefined();
    const lower = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      original.completedFacts(),
      resolveArtifactReaderLimits({ node_sea: { blob_bytes: 1 } }),
    );
    await expect(lower.nodeSea()).resolves.toBeUndefined();
    expect(Object.hasOwn(lower.completedFacts(), "nodeSea")).toBe(false);
    expect(lower.completedFacts().nodeSeaRecognitionFailure).toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.node_sea.blob_bytes",
        effective_value: 1,
      },
    });
    const restored = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      lower.completedFacts(),
      resolveArtifactReaderLimits(),
    );
    expect(await restored.nodeSea()).toEqual(location);
    expect(restored.completedFacts().nodeSeaRecognitionFailure).toBeUndefined();
    const recognitionLimited = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      restored.completedFacts(),
      resolveArtifactReaderLimits({
        node_sea: { recognition_header_count: 1 },
      }),
    );
    await expect(recognitionLimited.nodeSea()).resolves.toBeUndefined();
    expect(Object.hasOwn(recognitionLimited.completedFacts(), "nodeSea")).toBe(
      false,
    );
    expect(
      recognitionLimited.completedFacts().nodeSeaRecognitionFailure,
    ).toMatchObject({
      readerLimit: {
        parameter: "artifact_limits.node_sea.recognition_header_count",
        effective_value: 1,
        required_value: 3,
      },
    });
    const recognitionRestored = new ArtifactEmbeddedFormatProbes(
      path,
      source,
      undefined,
      recognitionLimited.completedFacts(),
      resolveArtifactReaderLimits({
        node_sea: { recognition_header_count: 3 },
      }),
    );
    expect(await recognitionRestored.nodeSea()).toEqual(location);
    expect(
      recognitionRestored.completedFacts().nodeSeaRecognitionFailure,
    ).toBeUndefined();
  });
});

it("distinguishes examined absence from unexamined formats and honors cancellation on a cached result", async () => {
  const root = await createTestTempDirectory("rea-embedded-probe-facts-");
  const path = join(root, "plain");
  await writeFile(path, "plain bytes without an embedded archive");
  const locate = vi.spyOn(pckLocation, "locateGodotPck");
  try {
    await withOwnedRegularFile(path, {}, async (source) => {
      const controller = new AbortController();
      const probes = new ArtifactEmbeddedFormatProbes(
        path,
        source,
        controller.signal,
      );
      await expect(probes.godotPck()).resolves.toBeUndefined();
      const facts = probes.completedFacts();
      expect(facts.godotPck).toBeNull();
      expect(Object.hasOwn(facts, "nodeSea")).toBe(false);
      expect(Object.hasOwn(facts, "denoStandalone")).toBe(false);
      expect(Object.hasOwn(facts, "pyInstaller")).toBe(false);
      const resumed = new ArtifactEmbeddedFormatProbes(
        path,
        source,
        controller.signal,
        facts,
      );
      await expect(resumed.godotPck()).resolves.toBeUndefined();
      expect(locate).toHaveBeenCalledTimes(1);
      const reason = new Error("cancel cached observation");
      controller.abort(reason);
      await expect(resumed.godotPck()).rejects.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
      expect(locate).toHaveBeenCalledTimes(1);
    });
  } finally {
    locate.mockRestore();
  }
});

it("leaves a failed probe unexamined so a subsequent successful observation can be retained", async () => {
  const root = await createTestTempDirectory("rea-embedded-probe-failure-");
  const path = join(root, "plain");
  await writeFile(path, "plain bytes without an embedded archive");
  const failure = Object.assign(new Error("injected read failure"), {
    code: "EIO",
  });
  const locate = vi
    .spyOn(pckLocation, "locateGodotPck")
    .mockRejectedValueOnce(failure);
  try {
    await withOwnedRegularFile(path, {}, async (source) => {
      const probes = new ArtifactEmbeddedFormatProbes(path, source);
      await expect(probes.godotPck()).rejects.toBe(failure);
      expect(Object.hasOwn(probes.completedFacts(), "godotPck")).toBe(false);
      await expect(probes.godotPck()).resolves.toBeUndefined();
      expect(probes.completedFacts().godotPck).toBeNull();
      expect(locate).toHaveBeenCalledTimes(2);
    });
  } finally {
    locate.mockRestore();
  }
});

it("reuses a located .NET header only for the same source and honors cached cancellation", async () => {
  const root = await createTestTempDirectory("rea-dotnet-probe-facts-");
  const path = join(root, "host");
  const fixture = dotnetBundleFixture();
  await writeFile(path, fixture.bytes);
  const locate = vi.spyOn(dotnetLayout, "findDotnetBundleHeader");
  try {
    const facts = await withOwnedRegularFile(path, {}, async (source) => {
      const controller = new AbortController();
      const first = new ArtifactEmbeddedFormatProbes(
        path,
        source,
        controller.signal,
      );
      expect(
        Object.hasOwn(first.completedFacts(), "dotnetBundleHeaderOffset"),
      ).toBe(false);
      await expect(first.dotnetBundle()).resolves.toBe(fixture.headerOffset);
      const completed = first.completedFacts();
      const resumed = new ArtifactEmbeddedFormatProbes(
        path,
        source,
        controller.signal,
        completed,
      );
      await expect(resumed.dotnetBundle()).resolves.toBe(fixture.headerOffset);
      expect(locate).toHaveBeenCalledTimes(1);
      const reason = new Error("cancel cached .NET observation");
      controller.abort(reason);
      await expect(resumed.dotnetBundle()).rejects.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
      return completed;
    });
    await appendFile(path, "changed");
    await withOwnedRegularFile(path, {}, async (source) => {
      expect(
        () => new ArtifactEmbeddedFormatProbes(path, source, undefined, facts),
      ).toThrow(
        expect.objectContaining({
          reason: "integrity",
          integrityCheck: "container-identity",
        }),
      );
    });
    expect(locate).toHaveBeenCalledTimes(1);
  } finally {
    locate.mockRestore();
  }
});

it("keeps a failed .NET probe unexamined before a successful absence observation", async () => {
  const root = await createTestTempDirectory("rea-dotnet-probe-retry-");
  const path = join(root, "plain");
  await writeFile(path, "plain bytes");
  const failure = new Error("injected marker read failure");
  const locate = vi
    .spyOn(dotnetLayout, "findDotnetBundleHeader")
    .mockRejectedValueOnce(failure);
  try {
    await withOwnedRegularFile(path, {}, async (source) => {
      const probes = new ArtifactEmbeddedFormatProbes(path, source);
      await expect(probes.dotnetBundle()).rejects.toBe(failure);
      expect(
        Object.hasOwn(probes.completedFacts(), "dotnetBundleHeaderOffset"),
      ).toBe(false);
      await expect(probes.dotnetBundle()).resolves.toBeUndefined();
      expect(probes.completedFacts().dotnetBundleHeaderOffset).toBeNull();
      expect(locate).toHaveBeenCalledTimes(2);
    });
  } finally {
    locate.mockRestore();
  }
});

it("caches a present Deno section and records examined absence", async () => {
  const root = await createTestTempDirectory("rea-deno-probe-facts-");
  const presentPath = join(root, "deno");
  const absentPath = join(root, "plain");
  await writeFile(presentPath, denoMachO());
  await writeFile(absentPath, "plain bytes without a Deno section");
  const locate = vi.spyOn(denoLocation, "locateDenoStandalone");
  try {
    await withOwnedRegularFile(presentPath, {}, async (source) => {
      const probes = new ArtifactEmbeddedFormatProbes(presentPath, source);
      expect(Object.hasOwn(probes.completedFacts(), "denoStandalone")).toBe(
        false,
      );
      const found = await probes.denoStandalone();
      expect(found.status).toBe("present");
      await expect(probes.denoStandalone()).resolves.toBe(found);
      expect(locate).toHaveBeenCalledTimes(1);
    });
    await withOwnedRegularFile(absentPath, {}, async (source) => {
      const probes = new ArtifactEmbeddedFormatProbes(absentPath, source);
      expect(Object.hasOwn(probes.completedFacts(), "denoStandalone")).toBe(
        false,
      );
      await expect(probes.denoStandalone()).resolves.toEqual({
        status: "absent",
      });
      expect(probes.completedFacts().denoStandalone).toEqual({
        status: "absent",
      });
    });
  } finally {
    locate.mockRestore();
  }
});

it("propagates I/O and cancellation errors from nodeSea without caching absence or recognition failure", async () => {
  const path = join(
    await createTestTempDirectory("rea-sea-probe-errors-"),
    "carrier",
  );
  await writeFile(path, nodeSeaElf({ fuse: "set", ownership: "section" }));
  const ioError = Object.assign(new Error("injected SEA read failure"), {
    code: "EIO",
  });
  const locate = vi
    .spyOn(nodeSeaLocation, "locateNodeSea")
    .mockRejectedValueOnce(ioError);
  try {
    await withOwnedRegularFile(path, {}, async (source) => {
      const probes = new ArtifactEmbeddedFormatProbes(path, source);
      await expect(probes.nodeSea()).rejects.toBe(ioError);
      expect(Object.hasOwn(probes.completedFacts(), "nodeSea")).toBe(false);
      expect(probes.completedFacts().nodeSeaRecognitionFailure).toBeUndefined();

      const controller = new AbortController();
      const cancelled = new ArtifactEmbeddedFormatProbes(
        path,
        source,
        controller.signal,
      );
      const reason = new Error("cancel SEA probe");
      controller.abort(reason);
      await expect(cancelled.nodeSea()).rejects.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
    });
  } finally {
    locate.mockRestore();
  }
});

it("reports unknown rather than absent from classifyEmbeddedExecutablePackage when Node SEA or Bun recognition is limited", async () => {
  const root = await createTestTempDirectory("rea-embedded-classify-unknown-");
  const seaPath = join(root, "sea-carrier");
  await writeFile(seaPath, nodeSeaElf({ fuse: "set", ownership: "section" }));
  await withOwnedRegularFile(seaPath, {}, async (source) => {
    const seaLimited = new ArtifactEmbeddedFormatProbes(
      seaPath,
      source,
      undefined,
      undefined,
      resolveArtifactReaderLimits({ node_sea: { blob_bytes: 1 } }),
    );
    await expect(
      classifyEmbeddedExecutablePackage(seaLimited, "elf"),
    ).resolves.toEqual({
      status: "unknown",
      limitations: [
        expect.stringMatching(/Node SEA recognition remains unknown/iu),
      ],
    });
  });

  const plainPath = join(root, "plain-elf");
  await writeFile(
    plainPath,
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, ...new Uint8Array(60)]),
  );
  const bunFailure = artifactReaderLimitFailure(
    "artifact_limits.bun.recognition_table_bytes",
    64,
    "bytes",
    128,
    "memory",
  );
  const bunSpy = vi
    .spyOn(bunLayout, "probeBunStandaloneGraph")
    .mockResolvedValueOnce({ status: "limited", failure: bunFailure });
  try {
    await withOwnedRegularFile(plainPath, {}, async (source) => {
      const bunLimited = new ArtifactEmbeddedFormatProbes(plainPath, source);
      await expect(
        classifyEmbeddedExecutablePackage(bunLimited, "elf"),
      ).resolves.toEqual({
        status: "unknown",
        limitations: [
          expect.stringMatching(/Bun graph recognition remains unknown/iu),
        ],
      });

      const plain = new ArtifactEmbeddedFormatProbes(plainPath, source);
      await expect(
        classifyEmbeddedExecutablePackage(plain, "elf"),
      ).resolves.toEqual({ status: "absent" });
    });
  } finally {
    bunSpy.mockRestore();
  }
});

it("keeps Nuitka inventories when a later fat slice stores the PyInstaller archive", async () => {
  const pyInstaller = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 313,
    members: [
      {
        name: "inner.bin",
        typeCode: "b",
        payload: Buffer.from("inner"),
        compress: false,
      },
    ],
  });
  const first = machoConstCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
    }),
    MACHO_CPUTYPE_ARM64,
  );
  const second = machoConstCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "inner.exe", flags: 0, content: pyInstaller }],
    }),
    MACHO_CPUTYPE_X64,
  );
  const fat = fatMachoCarrier([
    { cpuType: MACHO_CPUTYPE_ARM64, image: first.bytes },
    { cpuType: MACHO_CPUTYPE_X64, image: second.bytes },
  ]);
  const path = join(
    await createTestTempDirectory("rea-nuitka-fat-nested-"),
    "app",
  );
  await writeFile(path, fat.bytes);
  await withOwnedRegularFile(path, {}, async (source) => {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    // The archive lives in the second slice's KAX member. Checking only the
    // first slice's structure reported the claims as unrelated and replaced
    // the whole file with PyInstaller.
    await expect(
      classifyEmbeddedExecutablePackage(probes, "mach-o-universal"),
    ).resolves.toMatchObject({
      status: "present",
      package: { format: "nuitka" },
    });
    const facts = probes.completedFacts().nuitka;
    expect(facts).toMatchObject({ status: "located" });
    if (facts?.status !== "located") return;
    expect(facts.slices?.length).toBe(2);
  });
});
