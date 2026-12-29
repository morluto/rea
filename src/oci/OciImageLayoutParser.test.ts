import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { fstatSync } from "node:fs";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";

import {
  inspectOciImageLayoutInputSchema,
  OCI_IMAGE_LAYOUT_FORMAT,
  ociImageLayoutSchema,
} from "../domain/oci/imageLayout.js";
import { Budget } from "../domain/budget.js";
import { jsonByteLength } from "../domain/jsonSerialization.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { primaryAnalysisError } from "../domain/analysisErrorBase.js";
import { parseEvidence } from "../domain/evidence.js";
import {
  AnalysisCleanupLease,
  ArtifactFileCancelled,
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  DirectoryArtifactReader,
} from "../resources/index.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  ociSha256Digest,
  putOciBlob,
  putOciIndex,
  serializeIndex,
  writeMultiPlatformOciImageLayoutFixture,
  writeNestedOciIndexFixture,
  writeOciImageLayoutFixture,
  type OciImageLayoutFixtureOptions,
} from "./OciImageLayout.fixture.js";
import {
  OCI_IMAGE_LAYOUT_LIMITATIONS,
  OciImageLayoutRefusal,
  parseOciImageLayout,
} from "./OciImageLayoutParser.js";
import { OciImageLayoutProvider } from "./OciImageLayoutProvider.js";

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER = "application/vnd.oci.image.layer.v1.tar";
const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const DOCKER_MANIFEST_LIST =
  "application/vnd.docker.distribution.manifest.list.v2+json";
const UNKNOWN_TYPE = "application/vnd.example.unknown";
const OCI_LAYOUT_SNAPSHOT = { kind: "file-snapshot-hash", path: "oci-layout" };

type JsonObject = Record<string, unknown>;
type Report = Awaited<ReturnType<typeof inspectLayout>>;

const jsonText = (value: unknown): string =>
  typeof value === "string" ? value : `${JSON.stringify(value)}\n`;

const blobFile = (root: string, digest: string): string =>
  join(root, "blobs", ...digest.split(":"));

const readBlob = async (root: string, digest: string): Promise<JsonObject> =>
  JSON.parse(await readFile(blobFile(root, digest), "utf8")) as JsonObject;

const putDocument = async (
  root: string,
  mediaType: string,
  document: unknown,
) => {
  const json = jsonText(document);
  return {
    mediaType,
    digest: await putOciBlob(root, json),
    size: Buffer.byteLength(json),
  };
};

const writeIndex = async (root: string, index: unknown): Promise<void> => {
  await writeFile(join(root, "index.json"), jsonText(index));
};

const writeLayoutVersion = async (root: string): Promise<void> => {
  await writeFile(
    join(root, "oci-layout"),
    jsonText({ imageLayoutVersion: "1.0.0" }),
  );
};

const layoutFixture = async (options?: OciImageLayoutFixtureOptions) => {
  const root = await createTestTempDirectory("rea-oci-");
  return { root, ...(await writeOciImageLayoutFixture(root, options)) };
};

const editIndex = async (
  root: string,
  edit: (
    index: JsonObject & { manifests: unknown[] },
    entry: JsonObject,
  ) => void,
): Promise<void> => {
  const index = JSON.parse(
    await readFile(join(root, "index.json"), "utf8"),
  ) as JsonObject & { manifests: JsonObject[] };
  const [entry] = index.manifests;
  if (entry === undefined) throw new Error("fixture has no manifest");
  edit(index, entry);
  await writeIndex(root, index);
};

const layoutWithManifest = async (edit: (manifest: JsonObject) => void) => {
  const written = await layoutFixture();
  const { root, manifestDigest } = written;
  const manifest = await readBlob(root, manifestDigest);
  edit(manifest);
  await unlink(blobFile(root, manifestDigest));
  const edited = await putDocument(root, OCI_MANIFEST, manifest);
  await editIndex(root, (_index, entry) => Object.assign(entry, edited));
  return {
    ...written,
    manifestDigest: edited.digest,
    manifestSize: edited.size,
  };
};

const layoutWithLayer = async (edit: (layer: JsonObject) => void) =>
  await layoutWithManifest((manifest) => {
    const [layer] = manifest.layers as JsonObject[];
    if (layer === undefined) throw new Error("fixture has no layer");
    edit(layer);
  });

const layoutWithConfig = async (edit: (config: JsonObject) => unknown) => {
  const written = await layoutFixture();
  const { root, manifestDigest, configDigest } = written;
  const document = await readBlob(root, configDigest);
  const config = await putDocument(
    root,
    OCI_CONFIG,
    edit(document) ?? document,
  );
  await unlink(blobFile(root, configDigest));
  const manifest = await readBlob(root, manifestDigest);
  await unlink(blobFile(root, manifestDigest));
  const edited = await putDocument(root, OCI_MANIFEST, { ...manifest, config });
  await editIndex(root, (_index, entry) => Object.assign(entry, edited));
  return {
    ...written,
    configDigest: config.digest,
    manifestDigest: edited.digest,
    manifestSize: edited.size,
  };
};

const blobRow = (report: Report, digest: string) =>
  report.blobs.find((blob) => blob.digest === digest);

const findingKinds = (report: Report) =>
  report.findings.map((finding) => finding.kind);

const findingMessages = (report: Report) =>
  report.findings.map((finding) => finding.message);

const malformedFinding = (message: string, digest?: string) =>
  expect.objectContaining({
    kind: "malformed_blob_json",
    message: expect.stringContaining(message),
    ...(digest === undefined ? {} : { digest }),
  });

const manifestDescriptorOf = (written: {
  readonly manifestDigest: string;
  readonly manifestSize: number;
}) => ({
  mediaType: OCI_MANIFEST,
  digest: written.manifestDigest,
  size: written.manifestSize,
});

const parseFixtureLayout = (
  reader: DirectoryArtifactReader,
  input: z.input<typeof inspectOciImageLayoutInputSchema>,
) => parseOciImageLayout(reader, inspectOciImageLayoutInputSchema.parse(input));

const inspectLayout = async (
  root: string,
  extra: JsonObject = {},
  reader = new DirectoryArtifactReader(root),
) => {
  try {
    return ociImageLayoutSchema.parse(
      await parseFixtureLayout(reader, { path: root, ...extra }),
    );
  } finally {
    await reader.close();
  }
};

const expectRefusal = async (
  root: string,
  failure: JsonObject,
  limits: JsonObject = {},
): Promise<unknown> => {
  const refused: unknown = await inspectLayout(root, limits).catch(
    (cause: unknown) => cause,
  );
  expect(refused).toBeInstanceOf(OciImageLayoutRefusal);
  expect(refused).toMatchObject({
    failure,
    layoutObservation: OCI_LAYOUT_SNAPSHOT,
  });
  return refused;
};

const inspectWithProvider = async (path: string, limits: JsonObject = {}) => {
  const provider = new OciImageLayoutProvider();
  try {
    return await provider.inspect(
      inspectOciImageLayoutInputSchema.parse({ path, ...limits }),
    );
  } finally {
    await provider.close();
  }
};

const providerFailure = async (path: string, limits: JsonObject = {}) => {
  const result = await inspectWithProvider(path, limits);
  if (result.ok) throw new Error("Expected the provider to refuse");
  return result.error;
};

const expectDescriptorBytesLimit = async (root: string) => {
  const result = inspectLayout(root, { max_descriptor_bytes: 1024 });
  await expect(result).rejects.toBeInstanceOf(ParseFailureError);
  await expect(result).rejects.toMatchObject({
    failure: {
      kind: "limit",
      detail:
        "OCI image layout retained descriptor text exceeds the 1024-byte budget.",
      limit: { name: "max_descriptor_bytes", maximum: 1024 },
    },
  });
  await expect(result).rejects.not.toHaveProperty("failure.limit.required");
};

it("inventories a single-platform layout and keeps Env values by default", async () => {
  const written = await layoutFixture();
  const { root } = written;
  const report = await inspectLayout(root);
  expect(report.artifact.layout_version).toBe("1.0.0");
  expect(report.artifact.format).toBe("directory");
  expect(report.indexes).toHaveLength(1);
  expect(report.indexes[0]?.depth).toBe(0);
  expect(report.indexes[0]?.entries).toEqual([
    expect.objectContaining({
      media_type: OCI_MANIFEST,
      digest: written.manifestDigest,
      platform: expect.objectContaining({
        architecture: "amd64",
        os: "linux",
      }),
      annotations: expect.arrayContaining([
        {
          name: "org.opencontainers.image.ref.name",
          value: "latest",
        },
      ]),
    }),
  ]);
  expect(report.images).toHaveLength(1);
  const image = report.images[0];
  expect(image).toMatchObject({
    digest: written.manifestDigest,
    config_digest: written.configDigest,
    architecture: "amd64",
    os: "linux",
    user: "nobody",
    entrypoint: ["/bin/sh"],
    cmd: ["-c", "true"],
    working_dir: "/",
    stop_signal: "SIGTERM",
  });
  expect(image?.env).toEqual([
    { name: "PATH", value: "/usr/bin" },
    { name: "SECRET", value: "redact-me" },
  ]);
  expect(image?.exposed_ports).toEqual(["80/tcp"]);
  expect(image?.volumes).toEqual(["/data"]);
  expect(image?.history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        created_by: "/bin/sh -c #(nop) ADD layer",
        empty_layer: false,
      }),
      expect.objectContaining({
        created_by: "/bin/sh -c #(nop) ENV SECRET=redact-me",
        empty_layer: true,
      }),
    ]),
  );
  expect(image?.layers).toEqual([
    expect.objectContaining({
      digest: written.layerDigest,
      present: true,
    }),
  ]);
  expect(report.findings).toEqual([]);
  expect(report.coverage.status).toBe("complete");
  expect(report.coverage.blobs_hashed).toBeGreaterThanOrEqual(3);
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      OCI_IMAGE_LAYOUT_LIMITATIONS.directoryOnly,
      OCI_IMAGE_LAYOUT_LIMITATIONS.noLayerContents,
    ]),
  );
  expect(report.limitations).not.toContain(
    OCI_IMAGE_LAYOUT_LIMITATIONS.envRedacted,
  );
  const hashed = report.blobs.filter((blob) => blob.hashed);
  expect(hashed.length).toBeGreaterThan(0);
  expect(hashed.every((blob) => blob.sha256 !== null)).toBe(true);
});

it("preserves significant whitespace in config string facts", async () => {
  const { root } = await layoutFixture({
    config: { workingDir: "/app ", user: " nobody" },
  });
  const report = await inspectLayout(root);
  expect(report.images[0]).toMatchObject({
    working_dir: "/app ",
    user: " nobody",
  });
});

it("omits Env values when include_env_values is false", async () => {
  const { root } = await layoutFixture();
  const report = await inspectLayout(root, { include_env_values: false });
  expect(report.images[0]?.env).toEqual([
    { name: "PATH", value: null },
    { name: "SECRET", value: null },
  ]);
  expect(report.limitations).toContain(
    OCI_IMAGE_LAYOUT_LIMITATIONS.envRedacted,
  );
});

it("does not keep redacted Env values alive through their names", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const NAME = "A_REDACTED_ENV_NAME_LONG_ENOUGH_TO_SLICE";
  const roots = [];
  for (let layout = 0; layout < 8; layout += 1) {
    const { root } = await layoutFixture({
      config: {
        env: [`${NAME}=${"v".repeat(900_000)}${String(layout)}`],
      },
    });
    roots.push(root);
  }
  const reports = [];
  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  for (const root of roots)
    reports.push(await inspectLayout(root, { include_env_values: false }));
  gc();
  gc();
  const retained = process.memoryUsage().heapUsed - before;
  expect(reports.map((report) => report.images[0]?.env)).toEqual(
    Array.from({ length: 8 }, () => [{ name: NAME, value: null }]),
  );
  expect(retained).toBeLessThan(2 << 20);
});

it("reads the platform os.version member", async () => {
  const { root } = await layoutFixture();
  await editIndex(root, (_index, entry) => {
    entry.platform = { os: "windows", "os.version": "10.0.17763.1879" };
  });
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.entries[0]?.platform).toMatchObject({
    os: "windows",
    os_version: "10.0.17763.1879",
  });
});

it("inventories a multi-platform index", async () => {
  const root = await createTestTempDirectory("rea-oci-multi-");
  const written = await writeMultiPlatformOciImageLayoutFixture(root);
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.entries).toHaveLength(2);
  expect(report.images.map((image) => image.digest).sort()).toEqual(
    [written.amd64, written.arm64].sort(),
  );
  expect(report.images.map((image) => image.architecture).sort()).toEqual([
    "amd64",
    "arm64",
  ]);
  expect(report.findings).toEqual([]);
});

it("records a missing blob as a finding", async () => {
  const { root, layerDigest } = await layoutFixture();
  await unlink(blobFile(root, layerDigest));
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    expect.objectContaining({ kind: "missing_blob", digest: layerDigest }),
  );
  expect(report.images[0]?.layers[0]?.present).toBe(false);
  expect(report.coverage.status).toBe("partial");
});

it("recognizes a Docker foreign layer whose blob is absent", async () => {
  const media_type =
    "application/vnd.docker.image.rootfs.foreign.diff.tar.gzip";
  const { root, layerDigest } = await layoutWithLayer((layer) => {
    layer.mediaType = media_type;
    layer.urls = ["https://example.invalid/foreign-layer"];
  });
  await unlink(blobFile(root, layerDigest));
  const report = await inspectLayout(root);
  expect(report.images[0]?.layers[0]).toMatchObject({
    media_type,
    present: false,
  });
  expect(report.findings).toEqual([
    expect.objectContaining({ kind: "missing_blob", digest: layerDigest }),
  ]);
});

it("records a digest mismatch as a finding", async () => {
  const { root, layerDigest } = await layoutFixture();
  await writeFile(blobFile(root, layerDigest), "tampered");
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    expect.objectContaining({ kind: "digest_mismatch", digest: layerDigest }),
  );
  expect(report.coverage.status).toBe("complete");
});

it("verifies a sha512 blob against its own digest", async () => {
  const { root } = await layoutFixture();
  const digest = await putOciBlob(root, "sha512-layer", "sha512");
  await editIndex(root, ({ manifests }) =>
    manifests.push({ mediaType: OCI_LAYER, digest, size: 12 }),
  );
  const intact = await inspectLayout(root);
  expect(intact.findings).toEqual([]);
  expect(blobRow(intact, digest)).toMatchObject({
    hashed: true,
    sha512: digest.slice("sha512:".length),
  });
  await writeFile(blobFile(root, digest), "sha512-LAYER");
  expect((await inspectLayout(root)).findings).toEqual([
    expect.objectContaining({ kind: "digest_mismatch", digest }),
  ]);
});

it("records a size mismatch as a finding", async () => {
  const { root } = await layoutFixture();
  await editIndex(root, (_index, entry) => {
    entry.size = Number(entry.size) + 17;
  });
  expect(findingKinds(await inspectLayout(root))).toContain("size_mismatch");
});

it.each(["layerDigest", "configDigest"] as const)(
  "records a symlinked blob as a finding and does not follow it (%s)",
  async (referenced) => {
    const written = await layoutFixture();
    const { root, [referenced]: digest } = written;
    const blobPath = blobFile(root, digest);
    const target = `${blobPath}.real`;
    await rename(blobPath, target);
    await symlink(target, blobPath);
    const report = await inspectLayout(root);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ kind: "symlink_blob", digest }),
    );
    expect(blobRow(report, digest)).toMatchObject({
      kind: "symlink",
      present: false,
      hashed: false,
    });
    expect(report.coverage.status).toBe("partial");
  },
);

it("reports partial coverage when a referenced layer is a directory", async () => {
  const { root, layerDigest: digest } = await layoutFixture();
  await unlink(blobFile(root, digest));
  await mkdir(blobFile(root, digest));
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    expect.objectContaining({ kind: "missing_blob", digest }),
  );
  expect(blobRow(report, digest)).toMatchObject({
    kind: "other",
    present: false,
    hashed: false,
  });
  expect(report.images[0]?.layers[0]).toMatchObject({ digest, present: false });
  expect(report.coverage.status).toBe("partial");
});

it.each([["blobs"], ["blobs/sha256"]])(
  "reports a symlinked %s directory as unexamined, not empty",
  async (linked) => {
    const { root } = await layoutFixture();
    await writeIndex(root, { schemaVersion: 2, manifests: [] });
    const linkPath = join(root, ...linked.split("/"));
    const target = join(root, "elsewhere");
    await rename(linkPath, target);
    await symlink(target, linkPath);
    const report = await inspectLayout(root);
    expect(report.findings).toContainEqual({
      kind: "symlink_blob",
      digest: null,
      path: linked,
      message: `Blob directory ${linked} is a symlink and was not followed; blobs under it are not inventoried.`,
    });
    expect(report.coverage.status).toBe("partial");
  },
);

it.each([
  [
    "annotations",
    { bad: false },
    "annotations has 1 value that is not a string; it is omitted",
  ],
  ["annotations", ["x"], "annotations is not a JSON object; it is not modeled"],
  ["platform", [], "platform is not a JSON object; it is not modeled"],
  ["platform", null, "platform is not a JSON object; it is not modeled"],
  [
    "platform",
    { os: 7, architecture: "amd64" },
    "platform os is not a string; it is omitted",
  ],
])(
  "reports malformed index entry %s %j and keeps the entry",
  async (member, value, defect) => {
    const { root } = await layoutFixture();
    await editIndex(root, (_index, entry) => {
      entry[member] = value;
    });
    const report = await inspectLayout(root);
    expect(report.findings).toContainEqual(
      malformedFinding(`manifests[0] ${defect}.`),
    );
    expect(report.indexes[0]?.entries).toHaveLength(1);
    expect(report.coverage.status).toBe("partial");
  },
);

it.each([
  [{}, "os, architecture"],
  [{ os: "linux", architecture: null }, "architecture"],
  [{ architecture: "arm64", os: "  " }, "os"],
])(
  "reports an incomplete platform %j without dropping the descriptor",
  async (platform, missing) => {
    const { root } = await layoutFixture();
    await editIndex(root, (_index, entry) => {
      entry.platform = { ...platform, variant: "v8" };
    });
    const report = await inspectLayout(root);
    expect(report.findings).toEqual([
      malformedFinding(`manifests[0] platform lacks nonempty ${missing}.`),
    ]);
    expect(report.coverage.status).toBe("partial");
    expect(report.indexes[0]?.entries[0]?.platform?.variant).toBe("v8");
    expect(report.images).toHaveLength(1);
  },
);

it("allows a platform extension on a layer without index platform fields", async () => {
  const { root } = await layoutWithLayer((layer) => {
    layer.platform = { variant: "v8" };
  });
  const report = await inspectLayout(root);
  expect(report.images[0]?.layers).toHaveLength(1);
  expect(report.findings).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("allows a descriptor to omit the entire platform", async () => {
  const { root } = await layoutFixture();
  await editIndex(root, (_index, entry) => {
    delete entry.platform;
  });
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.entries[0]?.platform).toBeNull();
  expect(report.findings).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("keeps readable index entry annotations and platform without findings", async () => {
  const { root } = await layoutFixture();
  const platform = { os: "linux", architecture: "amd64" };
  await editIndex(root, (_index, entry) => {
    entry.annotations = { "org.example": "kept" };
    entry.platform = platform;
  });
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([]);
  expect(report.indexes[0]?.entries[0]).toMatchObject({
    annotations: [{ name: "org.example", value: "kept" }],
    platform,
  });
});

it.each([
  ["omitted", undefined, "lacks schemaVersion"],
  ["a string", "2", "schemaVersion is a string, not the number 2"],
  ["version 1", 1, "schemaVersion 1 is not 2"],
  ["version 3", 3, "schemaVersion 3 is not 2"],
])(
  "diagnoses an index whose schemaVersion is %s and keeps its entries",
  async (_label, version, defect) => {
    const { root } = await layoutFixture();
    await editIndex(root, (index) => {
      index.schemaVersion = version;
    });
    const report = await inspectLayout(root);
    expect(report.coverage.status).toBe("partial");
    expect(report.findings).toEqual([malformedFinding(defect)]);
    expect(report.indexes[0]?.entries).toHaveLength(1);
    expect(report.images).toHaveLength(1);
  },
);

it("diagnoses a manifest whose schemaVersion is not the number 2 and keeps its facts", async () => {
  const { root, manifestDigest, configDigest, layerDigest } =
    await layoutWithManifest((manifest) => {
      manifest.schemaVersion = "2";
    });
  const report = await inspectLayout(root);
  expect(report.coverage.status).toBe("partial");
  expect(report.findings).toEqual([
    malformedFinding(
      `Manifest ${manifestDigest} schemaVersion is a string, not the number 2`,
    ),
  ]);
  expect(report.images[0]).toMatchObject({
    config_digest: configDigest,
    layers: [expect.objectContaining({ digest: layerDigest })],
  });
});

it("charges each retained annotation record against max_descriptor_bytes", async () => {
  const { root } = await layoutFixture();
  await editIndex(root, (_index, entry) => {
    entry.annotations = Object.fromEntries(
      Array.from({ length: 400 }, (_value, position) => [
        position.toString(36).padStart(2, "0"),
        "",
      ]),
    );
  });
  await expectDescriptorBytesLimit(root);
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.entries[0]?.annotations).toHaveLength(400);
});

const OVERSIZE_INDEX = {
  schemaVersion: 2,
  mediaType: OCI_INDEX,
  manifests: [],
  padding: "x".repeat(2000),
};

it.each([
  ["an oversize index.json", OVERSIZE_INDEX, "limit", 256],
  [
    "an index.json whose manifests is not an array",
    { schemaVersion: 2, manifests: "not-an-array" },
    "malformed",
    undefined,
  ],
  ["malformed index.json", "{not-json", "malformed", undefined],
] as const)(
  "refuses %s and preserves the oci-layout snapshot",
  async (_name, index, kind, maximum) => {
    const { root } = await layoutFixture();
    await writeIndex(root, index);
    await expectRefusal(
      root,
      { kind },
      maximum === undefined ? {} : { max_json_bytes: maximum },
    );
  },
);

it("refuses an oversize config and preserves the oci-layout snapshot", async () => {
  const { root } = await layoutFixture({
    config: { labels: { padding: "x".repeat(4000) } },
  });
  await expectRefusal(
    root,
    { kind: "limit", limit: { name: "max_json_bytes", maximum: 2048 } },
    { max_json_bytes: 2048 },
  );
});

it("keeps a non-image config as an opaque hashed reference", async () => {
  const { root } = await layoutFixture();
  const configBytes = Buffer.alloc(4096, 0xff);
  const configDigest = await putOciBlob(root, configBytes);
  const manifest = await putDocument(root, OCI_MANIFEST, {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    artifactType: "application/vnd.example.artifact",
    config: {
      mediaType: "application/octet-stream",
      digest: configDigest,
      size: configBytes.length,
    },
    layers: [await putDocument(root, OCI_LAYER, "artifact-layer")],
  });
  await writeIndex(root, serializeIndex([manifest]));
  const report = await inspectLayout(root, { max_json_bytes: 2048 });
  expect(report.images).toHaveLength(1);
  expect(report.images[0]).toMatchObject({
    digest: manifest.digest,
    config_digest: configDigest,
    architecture: null,
    os: null,
  });
  expect(
    report.findings.filter((finding) => finding.digest === configDigest),
  ).toEqual([expect.objectContaining({ kind: "unknown_media_type" })]);
  expect(blobRow(report, configDigest)).toMatchObject({
    referenced: true,
    hashed: true,
  });
  expect(report.coverage.status).toBe("complete");
});

it("bounds a long repeated member name in a referenced blob finding", async () => {
  const { root } = await layoutFixture();
  const name = "n".repeat(8192);
  const nested = await putDocument(
    root,
    OCI_INDEX,
    `{"schemaVersion":2,"manifests":[],"${name}":1,"${name}":2}\n`,
  );
  await editIndex(root, ({ manifests }) => manifests.push(nested));
  const report = await inspectLayout(root);
  const finding = report.findings.find(
    ({ kind, digest }) =>
      kind === "malformed_blob_json" && digest === nested.digest,
  );
  expect(finding?.message).toContain(
    "repeats object member (a 8192-character name)",
  );
  expect(finding?.message.length).toBeLessThan(512);
});

it("reports a nested index whose manifests is not an array", async () => {
  const { root } = await layoutFixture();
  const nested = await putDocument(root, OCI_INDEX, {
    schemaVersion: 2,
    manifests: { digest: "x" },
  });
  await editIndex(root, ({ manifests }) => manifests.push(nested));
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    malformedFinding("manifests is not an array", nested.digest),
  );
  expect(
    report.indexes.find((entry) => entry.digest === nested.digest)?.entries,
  ).toEqual([]);
  expect(report.coverage.status).toBe("partial");
});

it("reports a manifest whose layers is not an array", async () => {
  const { root, manifestDigest } = await layoutWithManifest((manifest) => {
    manifest.layers = "not-an-array";
  });
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    malformedFinding("layers is not an array", manifestDigest),
  );
  expect(report.images[0]?.layers).toEqual([]);
  expect(report.coverage.status).toBe("partial");
});

it.each(["[]", "null"])(
  "reports a config whose root is %s and keeps the manifest layers",
  async (configJson) => {
    const { root, configDigest, layerDigest } = await layoutWithConfig(
      () => configJson,
    );
    const report = await inspectLayout(root);
    expect(report.findings).toContainEqual(
      malformedFinding("root is not a JSON object", configDigest),
    );
    expect(report.images[0]?.config_digest).toBe(configDigest);
    expect(report.images[0]?.layers).toEqual([
      expect.objectContaining({ digest: layerDigest, present: true }),
    ]);
    expect(report.coverage.status).toBe("partial");
  },
);

it("records nested index depth as a finding once the bound is exceeded", async () => {
  const root = await createTestTempDirectory("rea-oci-nested-");
  await writeNestedOciIndexFixture(root, 2);
  const report = await inspectLayout(root, { max_index_depth: 1 });
  expect(report.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "nested_index_depth_exceeded" }),
    ]),
  );
  expect(report.indexes.length).toBeGreaterThan(0);
  expect(report.indexes.every((index) => index.depth <= 1)).toBe(true);
  expect(report.coverage.status).toBe("partial");
});

it("leaves blobs past a truncated index walk unknown instead of unreferenced", async () => {
  const written = await layoutFixture();
  const { root } = written;
  const b = await putOciIndex(
    root,
    serializeIndex([manifestDescriptorOf(written)]),
  );
  const a = await putOciIndex(root, serializeIndex([b]));
  await writeIndex(root, serializeIndex([a]));
  const report = await inspectLayout(root, { max_index_depth: 1 });
  expect(
    report.findings.filter((finding) => finding.kind === "unreferenced_blob"),
  ).toEqual([]);
  const rowOf = (digest: string) => blobRow(report, digest);
  expect(rowOf(b.digest)?.referenced).toBe(true);
  expect(rowOf(written.manifestDigest)).toMatchObject({
    referenced: null,
    present: true,
    kind: "file",
  });
  const unknown = report.blobs.filter((blob) => blob.referenced === null);
  expect(unknown).toHaveLength(3);
  expect(report.blobs.some((blob) => blob.referenced === false)).toBe(false);
  for (const blob of unknown)
    expect(blob).toMatchObject({ present: true, kind: "file", hashed: false });
  expect(report.coverage.status).toBe("partial");
  expect(
    report.limitations.some((limitation) =>
      limitation.includes("reference graph was not fully examined"),
    ),
  ).toBe(true);
});

it("inventories an index a deeper path reaches first at its shallowest depth", async () => {
  const written = await layoutFixture();
  const { root } = written;
  const y = await putOciIndex(
    root,
    serializeIndex([manifestDescriptorOf(written)]),
  );
  const x = await putOciIndex(root, serializeIndex([y]));
  const a = await putOciIndex(root, serializeIndex([x]));
  await writeIndex(root, serializeIndex([a, x]));
  const report = await inspectLayout(root, { max_index_depth: 2 });
  expect(report.images.map((image) => image.digest)).toEqual([
    written.manifestDigest,
  ]);
  expect(report.indexes.find((entry) => entry.digest === x.digest)?.depth).toBe(
    1,
  );
  expect(
    report.findings.filter(
      (finding) => finding.kind === "nested_index_depth_exceeded",
    ),
  ).toEqual([]);
});

it("checks every declared size of a blob that several manifests share", async () => {
  const { root, manifestDigest, configDigest } = await layoutFixture();
  const manifest = await readBlob(root, manifestDigest);
  const config = manifest.config as JsonObject;
  const wrongSize = Number(config.size) + 1;
  config.size = wrongSize;
  const second = await putDocument(root, OCI_MANIFEST, manifest);
  await editIndex(root, ({ manifests }) => manifests.push(second));
  const report = await inspectLayout(root);
  const mismatches = report.findings.filter(
    ({ kind, digest }) => kind === "size_mismatch" && digest === configDigest,
  );
  expect(mismatches.length).toBeGreaterThan(0);
  for (const { message } of mismatches)
    expect(message).toContain(String(wrongSize));
});

it("reports a blob above 4 GiB as blob_oversize in a valid report", async () => {
  const declared = 5 * 1024 * 1024 * 1024;
  const { root, layerDigest: digest } = await layoutWithLayer((layer) => {
    layer.size = declared;
  });
  await truncate(blobFile(root, digest), declared);
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    expect.objectContaining({ kind: "blob_oversize", digest }),
  );
  expect(blobRow(report, digest)).toMatchObject({
    declared_size: declared,
    observed_size: declared,
    hashed: false,
  });
  expect(report.images[0]?.layers).toContainEqual(
    expect.objectContaining({ digest, size: declared }),
  );
});

it.each([
  ["a string", "5", 'size "5" is not a non-negative integer'],
  ["a negative number", -1, "size -1 is not a non-negative integer"],
  ["a fraction", 1.5, "size 1.5 is not a non-negative integer"],
  ["missing", undefined, "lacks a size"],
])(
  "reports a layer size that is %s as malformed and keeps the layer",
  async (_label, size, defect) => {
    const { root, manifestDigest, layerDigest } = await layoutWithLayer(
      (layer) => {
        layer.size = size;
      },
    );
    const report = await inspectLayout(root);
    expect(report.findings).toContainEqual(
      malformedFinding(`layers[0] ${defect}`, manifestDigest),
    );
    expect(report.images[0]?.layers).toContainEqual(
      expect.objectContaining({ digest: layerDigest, size: null }),
    );
    expect(report.coverage.status).toBe("partial");
  },
);

it("records unknown media types and unsupported digests", async () => {
  const { root } = await layoutFixture();
  const orphan = await putDocument(root, UNKNOWN_TYPE, "orphan-blob");
  const sha1 = { mediaType: OCI_LAYER, digest: `sha1:${"a".repeat(40)}` };
  await editIndex(root, ({ manifests }) =>
    manifests.push(orphan, { ...sha1, size: 4 }),
  );
  expect(findingKinds(await inspectLayout(root))).toEqual(
    expect.arrayContaining([
      "unknown_media_type",
      "unsupported_digest_algorithm",
    ]),
  );
});

it("keeps reference status unknown when an index entry is opaque", async () => {
  const { root } = await layoutFixture();
  const opaque = await putDocument(root, UNKNOWN_TYPE, "opaque-document");
  const child = await putOciBlob(root, "child-of-opaque");
  await editIndex(root, ({ manifests }) => manifests.push(opaque));
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    expect.objectContaining({
      kind: "unknown_media_type",
      digest: opaque.digest,
    }),
  );
  expect(findingKinds(report)).not.toContain("unreferenced_blob");
  expect(blobRow(report, child)?.referenced).toBeNull();
  expect(blobRow(report, opaque.digest)?.referenced).toBe(true);
  expect(report.coverage.status).toBe("partial");
});

const OCI_EMPTY_CONFIG = {
  mediaType: "application/vnd.oci.empty.v1+json",
  size: 2,
};

const putLayerManifest = async (
  root: string,
  layerBody: string,
  options: { config?: unknown; subject?: unknown } = {},
) => {
  const config =
    options.config === undefined
      ? await putDocument(root, OCI_EMPTY_CONFIG.mediaType, "{}")
      : await putDocument(root, OCI_CONFIG, options.config);
  const layer = await putDocument(root, `${OCI_LAYER}+gzip`, layerBody);
  const descriptor = await putDocument(root, OCI_MANIFEST, {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    config,
    layers: [layer],
    subject: options.subject,
  });
  return { descriptor, config: config.digest, layer: layer.digest };
};

const putIndex = async (
  root: string,
  manifests: unknown[],
  subject?: unknown,
) =>
  await putDocument(root, OCI_INDEX, {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests,
    subject,
  });

it("walks local subjects as references and hashes them", async () => {
  const { root } = await layoutFixture();
  const manifestSubject = await putLayerManifest(root, "manifest-subject");
  const nested = await putLayerManifest(root, "index-subject-entry");
  const indexSubject = await putIndex(root, [nested.descriptor]);
  const referrer = await putDocument(root, OCI_MANIFEST, {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    artifactType: "application/vnd.example.sbom",
    config: await putDocument(root, OCI_EMPTY_CONFIG.mediaType, "{}"),
    layers: [],
    subject: manifestSubject.descriptor,
  });
  await editIndex(root, (index) => {
    index.manifests.push(referrer);
    index.subject = indexSubject;
  });
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([]);
  for (const digest of [
    manifestSubject.descriptor.digest,
    manifestSubject.layer,
    indexSubject.digest,
    nested.descriptor.digest,
    nested.layer,
  ])
    expect(blobRow(report, digest)).toMatchObject({
      referenced: true,
      hashed: true,
      sha256: digest.slice("sha256:".length),
    });
  expect(report.images.map((image) => image.digest)).toEqual(
    expect.arrayContaining([
      manifestSubject.descriptor.digest,
      nested.descriptor.digest,
    ]),
  );
  expect(
    report.indexes.find((entry) => entry.digest === indexSubject.digest)?.depth,
  ).toBe(1);
  expect(report.coverage.status).toBe("complete");
});

it("reports the artifact type and subject that referrers declare", async () => {
  const written = await layoutFixture();
  const { root } = written;
  const image = manifestDescriptorOf(written);
  const sbomDescriptor = {
    ...(await putDocument(root, OCI_MANIFEST, {
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      artifactType: "application/spdx+json",
      config: await putDocument(root, OCI_EMPTY_CONFIG.mediaType, "{}"),
      layers: [],
      subject: image,
    })),
    artifactType: "application/vnd.example.listed",
  };
  const signaturesDescriptor = await putDocument(root, OCI_INDEX, {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    artifactType: "application/vnd.example.signatures",
    manifests: [sbomDescriptor],
    subject: image,
  });
  await writeIndex(root, serializeIndex([image, signaturesDescriptor]));
  const report = await inspectLayout(root);
  const subject = {
    media_type: image.mediaType,
    digest: image.digest,
    size: image.size,
    present: true,
  };
  const imageRow = report.images.find((row) => row.digest === image.digest);
  expect(imageRow).toBeDefined();
  expect(imageRow).not.toHaveProperty("artifact_type");
  expect(imageRow).not.toHaveProperty("subject");
  expect(
    report.images.find((row) => row.digest === sbomDescriptor.digest),
  ).toMatchObject({ artifact_type: "application/spdx+json", subject });
  const [rootIndex, nested] = report.indexes;
  expect(rootIndex).not.toHaveProperty("artifact_type");
  expect(rootIndex).not.toHaveProperty("subject");
  for (const entry of rootIndex?.entries ?? [])
    expect(entry).not.toHaveProperty("artifact_type");
  expect(nested).toMatchObject({
    digest: signaturesDescriptor.digest,
    artifact_type: "application/vnd.example.signatures",
    subject,
    entries: [
      {
        digest: sbomDescriptor.digest,
        artifact_type: "application/vnd.example.listed",
      },
    ],
  });
  expect(report.findings).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("marks a declared subject the layout does not hold as absent", async () => {
  const subject = {
    mediaType: OCI_MANIFEST,
    digest: `sha256:${"9".repeat(64)}`,
    size: 527,
  };
  const { root } = await layoutWithManifest((manifest) => {
    manifest.artifactType = "application/spdx+json";
    manifest.subject = subject;
  });
  const report = await inspectLayout(root);
  expect(report.images).toHaveLength(1);
  expect(report.images[0]).toMatchObject({
    artifact_type: "application/spdx+json",
    subject: {
      media_type: subject.mediaType,
      digest: subject.digest,
      size: subject.size,
      present: false,
    },
  });
  expect(report.findings).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("reports an artifactType that is not a string and omits it", async () => {
  const { root, manifestDigest } = await layoutWithManifest((manifest) => {
    manifest.artifactType = ["application/spdx+json"];
  });
  await editIndex(root, (index, entry) => {
    entry.artifactType = 7;
    index.artifactType = {};
  });
  const report = await inspectLayout(root);
  const [rootIndex] = report.indexes;
  expect(report.images[0]?.digest).toBe(manifestDigest);
  for (const row of [report.images[0], rootIndex, rootIndex?.entries[0]]) {
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("artifact_type");
  }
  const defect = "artifactType is not a string; it is omitted.";
  expect(new Set(findingKinds(report))).toEqual(
    new Set(["malformed_blob_json"]),
  );
  expect(findingMessages(report)).toEqual([
    `Index ${rootIndex?.digest} ${defect}`,
    `Index ${rootIndex?.digest} manifests[0] ${defect}`,
    `Manifest ${manifestDigest} ${defect}`,
  ]);
});

it.each([null, ""])("treats artifactType %j as omitted", async (value) => {
  const { root } = await layoutWithManifest((manifest) => {
    manifest.artifactType = value;
  });
  const report = await inspectLayout(root);
  expect(report.images).toHaveLength(1);
  expect(report.images[0]).not.toHaveProperty("artifact_type");
  expect(report.findings).toEqual([]);
});

it("charges declared artifact types against max_descriptor_bytes", async () => {
  const artifactType = `application/${"x".repeat(1024)}`;
  const inManifest = await layoutWithManifest((manifest) => {
    manifest.artifactType = artifactType;
  });
  await expectDescriptorBytesLimit(inManifest.root);

  const { root } = await layoutFixture();
  await editIndex(root, (_index, entry) => {
    entry.artifactType = artifactType;
  });
  await expectDescriptorBytesLimit(root);
  const report = await inspectLayout(root, { max_descriptor_bytes: 2048 });
  expect(report.indexes[0]?.entries[0]?.artifact_type).toBe(artifactType);
});

it("reports a subject whose digest is not a valid OCI digest", async () => {
  const { root } = await layoutFixture();
  const subject = { mediaType: OCI_MANIFEST, digest: "not-a-digest", size: 1 };
  const { descriptor, layer } = await putLayerManifest(root, "bad-subject", {
    subject,
  });
  const nested = await putIndex(root, [descriptor], subject);
  await editIndex(root, ({ manifests }) => manifests.push(nested));
  const report = await inspectLayout(root);
  for (const owner of [descriptor.digest, nested.digest])
    expect(report.findings).toContainEqual(
      malformedFinding(
        `${owner} subject digest "not-a-digest" is not a valid OCI digest`,
      ),
    );
  expect(report.images.map((image) => image.digest)).toContain(
    descriptor.digest,
  );
  for (const row of [...report.images, ...report.indexes])
    expect(row).not.toHaveProperty("subject");
  expect(blobRow(report, layer)?.referenced).toBe(true);
  expect(report.coverage.status).not.toBe("complete");
});

it("walks the blob stored under index.json's digest as its own index", async () => {
  const { root } = await layoutFixture();
  const child = await putLayerManifest(root, "root-digest-blob-layer");
  const nestedDigest = `sha256:${"ab".repeat(32)}`;
  await editIndex(root, ({ manifests }) =>
    manifests.push({ mediaType: OCI_INDEX, digest: nestedDigest, size: 1 }),
  );
  const rootDigest = ociSha256Digest(await readFile(join(root, "index.json")));
  await writeFile(
    blobFile(root, rootDigest),
    serializeIndex([child.descriptor]),
  );
  await writeFile(
    blobFile(root, nestedDigest),
    serializeIndex([{ mediaType: OCI_INDEX, digest: rootDigest, size: 1 }]),
  );
  const report = await inspectLayout(root);
  const childDigest = child.descriptor.digest;
  expect(report.images.map((image) => image.digest)).toContain(childDigest);
  for (const digest of [childDigest, child.config, child.layer])
    expect(blobRow(report, digest)).toMatchObject({
      referenced: true,
      hashed: true,
    });
  expect(findingKinds(report)).not.toContain("unreferenced_blob");
  expect(
    report.indexes
      .find((entry) => entry.digest === rootDigest && entry.depth === 2)
      ?.entries.map((entry) => entry.digest),
  ).toEqual([childDigest]);
});

it("walks a chain of manifest subjects iteratively in owner-first order", async () => {
  const root = await createTestTempDirectory("rea-oci-");
  await writeLayoutVersion(root);
  const link = async (architecture: string, subject?: unknown) =>
    await putLayerManifest(root, `chain-${architecture}`, {
      config: imageConfig({ architecture }),
      subject,
    });
  const m3 = await link("riscv64");
  const m2 = await link("arm64", m3.descriptor);
  const m1 = await link("amd64", m2.descriptor);
  await writeIndex(root, serializeIndex([m1.descriptor]));
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([]);
  expect(report.coverage.status).toBe("complete");
  expect(
    report.images.map(({ digest, architecture }) => [digest, architecture]),
  ).toEqual([
    [m1.descriptor.digest, "amd64"],
    [m2.descriptor.digest, "arm64"],
    [m3.descriptor.digest, "riscv64"],
  ]);
  for (const { descriptor, config, layer } of [m1, m2, m3])
    for (const digest of [descriptor.digest, config, layer])
      expect(blobRow(report, digest)).toMatchObject({
        referenced: true,
        hashed: true,
        sha256: digest.slice("sha256:".length),
      });
});

it("keeps a present subject index within max_index_depth", async () => {
  const { root } = await layoutFixture();
  const deepest = await putLayerManifest(root, "past-the-depth-bound");
  const deeper = await putIndex(root, [deepest.descriptor]);
  const subject = await putIndex(root, [], deeper);
  await editIndex(root, (index) => {
    index.subject = subject;
  });
  const report = await inspectLayout(root, { max_index_depth: 1 });
  expect(report.findings).toEqual([
    expect.objectContaining({
      kind: "nested_index_depth_exceeded",
      digest: deeper.digest,
    }),
  ]);
  expect(report.indexes.map((entry) => entry.depth)).toEqual([0, 1]);
  expect(blobRow(report, deepest.layer)?.referenced).toBeNull();
  expect(report.coverage.status).toBe("partial");
});

it("reports a present subject with an unknown media type", async () => {
  const { root } = await layoutFixture();
  const subject = await putDocument(root, UNKNOWN_TYPE, "opaque-subject");
  const child = await putOciBlob(root, "opaque-subject-child");
  await editIndex(root, (index) => {
    index.subject = subject;
  });
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.subject).toEqual({
    media_type: UNKNOWN_TYPE,
    digest: subject.digest,
    size: subject.size,
    present: true,
  });
  expect(report.findings).toEqual([
    expect.objectContaining({
      kind: "unknown_media_type",
      digest: subject.digest,
    }),
  ]);
  expect(blobRow(report, subject.digest)?.referenced).toBe(true);
  expect(blobRow(report, child)?.referenced).toBeNull();
  expect(report.coverage.status).not.toBe("complete");
});

it("keeps blobs unknown under a present subject with an unsupported digest", async () => {
  const { root } = await layoutFixture();
  const digest = `sha1:${"b".repeat(40)}`;
  await mkdir(join(root, "blobs", "sha1"));
  await writeFile(blobFile(root, digest), "{}");
  const child = await putOciBlob(root, "sha1-subject-child");
  await editIndex(root, (index) => {
    index.subject = { mediaType: OCI_MANIFEST, digest, size: 2 };
  });
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.subject).toMatchObject({ digest, present: true });
  expect(findingKinds(report)).not.toContain("unreferenced_blob");
  expect(blobRow(report, child)?.referenced).toBeNull();
  expect(report.coverage.status).not.toBe("complete");
});

it("keeps a declared subject whose blob directory is linked and unexamined", async () => {
  const { root } = await layoutFixture();
  const hex = "c".repeat(128);
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, hex), "{}");
  await symlink(
    elsewhere,
    join(root, "blobs", "sha512"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const subject = {
    mediaType: OCI_MANIFEST,
    digest: `sha512:${hex}`,
    size: 2,
  };
  await editIndex(root, (index) => {
    index.subject = subject;
  });
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.subject).toEqual({
    media_type: subject.mediaType,
    digest: subject.digest,
    size: subject.size,
    present: null,
  });
  expect(report.coverage.status).toBe("partial");
});

it("reports a subject it cannot model and keeps blobs unknown", async () => {
  const { root } = await layoutFixture();
  await editIndex(root, (index) => {
    index.subject = "not-a-descriptor";
  });
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([
    malformedFinding("subject is not a JSON object"),
  ]);
  expect(report.coverage.status).not.toBe("complete");
});

const upperHex = (digest: string): string => {
  const [algorithm, hex] = digest.split(":");
  return `${algorithm}:${hex?.toUpperCase()}`;
};

it("treats a blob named by an uppercase-hex descriptor as referenced", async () => {
  const { root } = await layoutFixture();
  const blob = await putDocument(root, UNKNOWN_TYPE, "uppercase-blob");
  await editIndex(root, ({ manifests }) =>
    manifests.push({ ...blob, digest: upperHex(blob.digest) }),
  );
  const report = await inspectLayout(root);
  expect(findingKinds(report)).not.toContain("unreferenced_blob");
  const path = `blobs/${blob.digest.replace(":", "/")}`;
  expect(report.blobs.filter((entry) => entry.path === path)).toEqual([
    expect.objectContaining({ referenced: true }),
  ]);
});

it("walks a manifest listed after a path-shaped spelling of its digest", async () => {
  const written = await layoutFixture();
  const { root, manifestDigest } = written;
  const manifest = manifestDescriptorOf(written);
  const digest = `blobs/${manifestDigest.replace(":", "/")}`;
  await writeIndex(root, serializeIndex([{ ...manifest, digest }, manifest]));
  const report = await inspectLayout(root);
  expect(report.images.map((image) => image.digest)).toEqual([manifestDigest]);
  expect(report.images[0]?.layers).toHaveLength(1);
});

it("hashes a blob named by several hex-casing spellings once", async () => {
  const { root, layerDigest } = await layoutFixture();
  const baseline = await inspectLayout(root);
  const upper = upperHex(layerDigest);
  const spellings = [upper, upper.slice(0, 39) + layerDigest.slice(39)];
  await editIndex(root, ({ manifests }) =>
    manifests.push(
      ...spellings.map((digest) => ({
        mediaType: OCI_LAYER,
        digest,
        size: 11,
      })),
    ),
  );
  const report = await inspectLayout(root);
  expect(report.coverage.blobs_hashed).toBe(baseline.coverage.blobs_hashed);
  const sha256 = blobRow(report, layerDigest)?.sha256;
  for (const digest of spellings)
    expect(blobRow(report, digest)).toMatchObject({ hashed: true, sha256 });
});

it("walks an index and manifest named by hex-casing aliases once", async () => {
  const written = await layoutFixture();
  const { root } = written;
  const aliased = (descriptor: { digest: string }) => [
    descriptor,
    { ...descriptor, digest: upperHex(descriptor.digest) },
  ];
  const nested = await putDocument(
    root,
    OCI_INDEX,
    serializeIndex(aliased(manifestDescriptorOf(written))),
  );
  await writeIndex(root, serializeIndex(aliased(nested)));
  const report = await inspectLayout(root);
  expect(report.indexes.map((entry) => entry.depth)).toEqual([0, 1]);
  expect(report.images).toHaveLength(1);
  expect(report.indexes[0]?.entries.map((entry) => entry.digest)).toEqual([
    nested.digest,
    upperHex(nested.digest),
  ]);
});

it("reports a descriptor it cannot model instead of dropping it silently", async () => {
  const { root } = await layoutFixture();
  const digest = await putOciBlob(root, "descriptor-without-media-type");
  await editIndex(root, ({ manifests }) =>
    manifests.push({ digest, size: 29 }, "not-a-descriptor"),
  );
  const report = await inspectLayout(root);
  expect(
    report.findings.filter(({ kind }) => kind === "malformed_blob_json"),
  ).toEqual([
    malformedFinding(
      `manifests[1] lacks a string mediaType (digest ${digest})`,
    ),
    malformedFinding("manifests[2] is not a JSON object"),
  ]);
  expect(report.indexes[0]?.entries).toHaveLength(1);
});

const sha1LayerLayout = async (declaredSize: number) => {
  const digest = `sha1:${"a".repeat(40)}`;
  const { root } = await layoutWithManifest((manifest) =>
    (manifest.layers as unknown[]).push({
      mediaType: OCI_LAYER,
      digest,
      size: declaredSize,
    }),
  );
  const path = `blobs/${digest.replace(":", "/")}`;
  await mkdir(join(root, "blobs", "sha1"));
  await writeFile(join(root, path), "layer");
  const unsupported = {
    kind: "unsupported_digest_algorithm",
    digest,
    path: null,
    message: `Digest ${digest} uses an unsupported algorithm.`,
  };
  return { root, digest, path, unsupported };
};

it.each([
  ["a matching", 5],
  ["a mismatched", 6],
])(
  "reports an unsupported layer digest with %s declared size as present but unhashed",
  async (_name, declared) => {
    const { root, digest, path, unsupported } = await sha1LayerLayout(declared);
    const report = await inspectLayout(root);
    expect(report.findings).toEqual([
      unsupported,
      ...(declared === 5
        ? []
        : [
            {
              kind: "size_mismatch",
              digest,
              path,
              message: `Blob ${digest} declared size 6 disagrees with file size 5.`,
            },
          ]),
    ]);
    expect(blobRow(report, digest)).toMatchObject({
      path,
      kind: "file",
      declared_size: declared,
      observed_size: 5,
      present: true,
      hashed: false,
      sha256: null,
      sha512: null,
      referenced: true,
    });
    expect(
      report.images[0]?.layers.find((layer) => layer.digest === digest),
    ).toMatchObject({ present: true });
    expect(report.coverage).toMatchObject({
      status: "partial",
      blobs_hashed: 3,
    });
  },
);

it.each([
  ["missing", "missing_blob"],
  ["symlink", "symlink_blob"],
] as const)(
  "reports a %s unsupported-digest blob as a presence defect",
  async (kind, finding) => {
    const { root, digest, path, unsupported } = await sha1LayerLayout(5);
    await rename(join(root, path), join(root, "outside"));
    if (kind === "symlink")
      await symlink(join(root, "outside"), join(root, path));
    const report = await inspectLayout(root);
    expect(report.findings).toEqual([
      unsupported,
      expect.objectContaining({ kind: finding, digest, path }),
    ]);
    expect(blobRow(report, digest)).toMatchObject({ kind, present: false });
  },
);

it("keeps a referenced blob under a symlinked sha1 directory unexamined, not missing", async () => {
  const { root, digest, path } = await sha1LayerLayout(5);
  await rename(join(root, "blobs", "sha1"), join(root, "elsewhere"));
  await symlink(join(root, "elsewhere"), join(root, "blobs", "sha1"));
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual({
    kind: "symlink_blob",
    digest,
    path,
    message: `Blob ${digest} is under symlinked directory blobs/sha1, which was not followed.`,
  });
  expect(findingKinds(report)).not.toContain("missing_blob");
  expect(blobRow(report, digest)).toMatchObject({
    kind: "symlink",
    present: false,
  });
  expect(report.coverage.status).toBe("partial");
});

it("keeps referenced sha256 blobs under a symlinked blob directory unexamined, not missing", async () => {
  const { root, manifestDigest: digest } = await layoutFixture();
  await rename(join(root, "blobs", "sha256"), join(root, "elsewhere"));
  await symlink(join(root, "elsewhere"), join(root, "blobs", "sha256"));
  const report = await inspectLayout(root);
  expect(findingKinds(report)).not.toContain("missing_blob");
  expect(report.findings).toContainEqual(
    expect.objectContaining({
      kind: "symlink_blob",
      digest,
      path: `blobs/${digest.replace(":", "/")}`,
    }),
  );
  expect(blobRow(report, digest)).toMatchObject({
    kind: "symlink",
    present: false,
  });
  expect(report.coverage.status).toBe("partial");
});

it("refuses a missing oci-layout as malformed input", async () => {
  const root = await createTestTempDirectory("rea-oci-empty-");
  const inspected = inspectLayout(root);
  await expect(inspected).rejects.toBeInstanceOf(ParseFailureError);
  await expect(inspected).rejects.toMatchObject({
    failure: {
      kind: "malformed",
      format: OCI_IMAGE_LAYOUT_FORMAT,
      detail: "Selected directory has no oci-layout file.",
    },
  });
});

const INVALID_PATH = {
  _tag: "AnalysisInputError",
  issues: [expect.objectContaining({ path: ["path"] })],
};

it.each([
  [
    "a non-directory selection as an unsupported target",
    ["not-a-layout"],
    {
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "unsupported", format: OCI_IMAGE_LAYOUT_FORMAT },
    },
  ],
  ["a missing directory as an invalid path", ["missing"], INVALID_PATH],
  [
    "a path under a regular file as an invalid path",
    ["not-a-layout", "child"],
    INVALID_PATH,
  ],
] as const)("projects %s", async (_name, selection, error) => {
  const root = await createTestTempDirectory("rea-oci-missing-");
  await writeFile(join(root, "not-a-layout"), "not a directory");
  expect(await providerFailure(join(root, ...selection))).toMatchObject(error);
});

const failFirstReaderClose = () => {
  const nativeClose = DirectoryArtifactReader.prototype.close;
  const close = vi
    .spyOn(DirectoryArtifactReader.prototype, "close")
    .mockImplementation(function (this: DirectoryArtifactReader) {
      return nativeClose.call(this);
    })
    .mockRejectedValueOnce(new Error("controlled close failure"));
  onTestFinished(() => close.mockRestore());
  return close;
};

it("keeps the parse refusal and its layout snapshot when reader cleanup also fails", async () => {
  const { root } = await layoutFixture();
  await writeIndex(root, OVERSIZE_INDEX);
  failFirstReaderClose();
  const provider = new OciImageLayoutProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect(
    inspectOciImageLayoutInputSchema.parse({ path: root, max_json_bytes: 256 }),
  );
  if (result.ok) throw new Error("Expected the provider to refuse");
  expect(result.error.cleanupIncomplete).toBe(true);
  const primary = primaryAnalysisError(result.error);
  expect(primary.message).toContain("index.json exceeds the 256-byte budget");
  expect(primary.partialObservation).toMatchObject(OCI_LAYOUT_SNAPSHOT);
});

it("keeps malformed index.json as the primary when its handle close fails", async () => {
  const { root } = await layoutFixture();
  await writeIndex(root, "{not json");
  const nativeClose = OwnedFileHandle.prototype.close;
  const index = await stat(join(root, "index.json"));
  const faulted: string[] = [];
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(function (this: OwnedFileHandle) {
      const opened = fstatSync(this.handle.fd);
      if (opened.dev === index.dev && opened.ino === index.ino) {
        faulted.push("index.json");
        return Promise.reject(new Error("controlled handle close failure"));
      }
      return nativeClose.call(this);
    });
  const provider = new OciImageLayoutProvider();
  onTestFinished(async () => {
    close.mockRestore();
    await provider.close();
  });
  const result = await provider.inspect(
    inspectOciImageLayoutInputSchema.parse({ path: root }),
  );
  if (result.ok) throw new Error("Expected the provider to refuse");
  const primary = primaryAnalysisError(result.error);
  expect(new Set(faulted)).toEqual(new Set(["index.json"]));
  expect(primary).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    failure: { kind: "malformed" },
    partialObservation: OCI_LAYOUT_SNAPSHOT,
  });
  expect(JSON.stringify(primary)).toContain("is not valid JSON");
});

it("keeps the completed inventory when reader cleanup fails, then retries cleanup", async () => {
  const { root } = await layoutFixture();
  const close = failFirstReaderClose();
  const provider = new OciImageLayoutProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect(
    inspectOciImageLayoutInputSchema.parse({ path: root }),
  );
  if (result.ok) throw new Error("Expected incomplete cleanup");
  expect(result.error.cleanupIncomplete).toBe(true);
  const report = ociImageLayoutSchema.parse(
    parseEvidence(result.error.partialObservation).normalized_result,
  );
  expect(report.artifact.path).toBe(root);
  expect(report.images.length).toBeGreaterThan(0);
  await provider.close();
  expect(close).toHaveBeenCalledTimes(2);
});

it.each([
  ["2.0.0", '"2.0.0"'],
  [" 1.0.0 ", '" 1.0.0 "'],
  ["x".repeat(33), "(a 33-character string)"],
])(
  "refuses unsupported OCI layout version %s before reading the index",
  async (layoutVersion, display) => {
    const { root } = await layoutFixture({ layoutVersion });
    const content = await readFile(join(root, "oci-layout"));
    await writeIndex(root, "{invalid");
    const primary = primaryAnalysisError(await providerFailure(root));
    expect(primary).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "unsupported",
        format: OCI_IMAGE_LAYOUT_FORMAT,
        field: "imageLayoutVersion",
        detail: expect.stringContaining(`imageLayoutVersion ${display}`),
      },
      partialObservation: {
        ...OCI_LAYOUT_SNAPSHOT,
        sha256: createHash("sha256").update(content).digest("hex"),
        bytes: content.length,
      },
    });
  },
);

it.each([
  ["invalid UTF-8", Buffer.from([0x7b, 0xff, 0x7d]), "is not valid UTF-8"],
  ["invalid JSON", "{not json", "is not valid JSON"],
  [
    "a duplicate member",
    '{"imageLayoutVersion":"1.0.0","imageLayoutVersion":"1.0.0"}',
    "repeats object member",
  ],
  ["no imageLayoutVersion", "{}\n", "missing imageLayoutVersion"],
])(
  "keeps the oci-layout snapshot when oci-layout holds %s",
  async (_case, content, message) => {
    const { root } = await layoutFixture();
    await writeFile(join(root, "oci-layout"), content);
    const primary = primaryAnalysisError(await providerFailure(root));
    expect(JSON.stringify(primary)).toContain(message);
    expect(primary.partialObservation).toMatchObject({
      ...OCI_LAYOUT_SNAPSHOT,
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: content.length,
    });
  },
);

type Walk = DirectoryArtifactReader["entries"];
type WalkOptions = Exclude<
  NonNullable<Parameters<Walk>[1]>,
  (...args: never[]) => unknown
>;

class WalkingReader extends DirectoryArtifactReader {
  constructor(
    root: string,
    private readonly walk: (
      walkWith: (changed?: Partial<WalkOptions>) => ReturnType<Walk>,
      options: WalkOptions,
    ) => ReturnType<Walk>,
  ) {
    super(root);
  }

  override async *entries(...args: Parameters<Walk>): ReturnType<Walk> {
    const [signal, selection] = args;
    const options =
      typeof selection === "function"
        ? { descendInto: selection }
        : (selection ?? {});
    yield* this.walk(
      (changed) => super.entries(signal, { ...options, ...changed }),
      options,
    );
  }
}

it("keeps the directory reader's unknown coverage and its limitation", async () => {
  const { root } = await layoutFixture();
  const skipped = "Directory contains 1 entry name(s) that were skipped.";
  let yielded = 0;
  const report = await inspectLayout(
    root,
    {},
    new WalkingReader(root, async function* (walkWith, options) {
      for await (const entry of walkWith({ onCoverage: () => undefined })) {
        yielded += 1;
        yield entry;
      }
      options.onCoverage?.({
        status: "unknown",
        limitations: [skipped],
        examinedEntries: yielded + 1,
      });
    }),
  );
  expect(report.coverage).toMatchObject({
    status: "unknown",
    entries_examined: yielded + 1,
  });
  expect(report.limitations).toContain(skipped);
});

it("keeps unknown coverage when the reader omits a non-file blob entry", async () => {
  const { root } = await layoutFixture();
  const report = await inspectLayout(
    root,
    {},
    new WalkingReader(root, async function* (walkWith, options) {
      options.onOmission?.({ path: "blobs/sha256/pipe", kind: "fifo" });
      yield* walkWith();
    }),
  );
  expect(report.coverage.status).toBe("unknown");
  expect(report.limitations.join("\n")).toContain("blobs/sha256/pipe (fifo)");
});

it.skipIf(process.platform === "win32")(
  "counts omitted FIFO entries in entries_examined with a plain DirectoryArtifactReader",
  async () => {
    const { root } = await layoutFixture();
    const baseline = await inspectLayout(root);
    execFileSync("mkfifo", [join(root, "blobs", "sha256", "pipe")]);
    const report = await inspectLayout(root);
    expect(report.blobs).toEqual(baseline.blobs);
    expect(report.coverage).toMatchObject({
      status: "unknown",
      entries_examined: baseline.coverage.entries_examined + 1,
    });
    expect(report.limitations.join("\n")).toContain("blobs/sha256/pipe (fifo)");
  },
);

it("classifies referenced blobs reported via onOmission as non-regular entries rather than missing", async () => {
  const { root, layerDigest, configDigest } = await layoutFixture();
  const omitted = new Map(
    [layerDigest, configDigest].map((digest) => [
      `blobs/${digest.replace(":", "/")}`,
      digest,
    ]),
  );
  const reader = new WalkingReader(
    root,
    async function* (walkWith, { onOmission }) {
      for await (const entry of walkWith())
        if (omitted.has(entry.path))
          onOmission?.({ path: entry.path, kind: "fifo" });
        else yield entry;
    },
  );
  const open = vi.spyOn(reader, "open");
  const inspectFile = vi.spyOn(reader, "inspectFile");
  const report = await inspectLayout(root, {}, reader);
  expect(report.images[0]?.layers[0]).toMatchObject({
    digest: layerDigest,
    present: false,
  });
  for (const [path, digest] of omitted) {
    expect(blobRow(report, digest)).toMatchObject({
      kind: "other",
      present: false,
      hashed: false,
      referenced: true,
    });
    expect(
      report.findings.filter((finding) => finding.digest === digest),
    ).toEqual([
      {
        kind: "missing_blob",
        digest,
        path,
        message: `Referenced blob ${digest} is not a regular file.`,
      },
    ]);
  }
  const opened = [...open.mock.calls, ...inspectFile.mock.calls].map(
    ([entry]) => entry.path,
  );
  expect(opened).toContain("index.json");
  for (const path of omitted.keys()) expect(opened).not.toContain(path);
  expect(report.coverage.status).toBe("unknown");
  expect(report.limitations.join("\n")).toContain(
    "Directory traversal omitted 2 entries",
  );
});

it("keeps a reader failure on a referenced blob instead of a JSON finding", async () => {
  const { root, manifestDigest } = await layoutFixture();
  const failure = new ArtifactReaderFailure("io", "controlled close failure");
  class FailingReader extends DirectoryArtifactReader {
    override async inspectFile<Value>(
      entry: Parameters<DirectoryArtifactReader["inspectFile"]>[0],
      inspect: (file: FileHandle) => Promise<Value>,
      signal?: AbortSignal,
    ): Promise<Value> {
      const value = await super.inspectFile(entry, inspect, signal);
      if (entry.path === `blobs/${manifestDigest.replace(":", "/")}`)
        throw failure;
      return value;
    }
  }
  await expect(inspectLayout(root, {}, new FailingReader(root))).rejects.toBe(
    failure,
  );
  expect(failure.partialObservation).toMatchObject(OCI_LAYOUT_SNAPSHOT);
});

it.each([
  {
    name: "its descriptor close fails",
    finalize: (path: string, value: unknown) =>
      new ArtifactFileCleanupFailure(
        new RegularFileCleanupFailure({
          path,
          owner: { close: async () => undefined } as never,
          outcome: { kind: "completed", value },
          cleanupCause: new Error("controlled close failure"),
        }),
        new AnalysisCleanupLease(async () => undefined, [path]),
      ),
  },
  {
    name: "cancellation arrives during its close",
    finalize: (_path: string, value: unknown) =>
      new ArtifactFileCancelled({
        reason: new Error("controlled cancellation"),
        outcome: { kind: "completed", value },
      }),
  },
])(
  "keeps the completed oci-layout snapshot when $name",
  async ({ finalize }) => {
    const { root } = await layoutFixture();
    const layoutBytes = await readFile(join(root, "oci-layout"));
    let failure: ArtifactReaderFailure | undefined;
    class FinalizingReader extends DirectoryArtifactReader {
      override async inspectFile<Value>(
        entry: Parameters<DirectoryArtifactReader["inspectFile"]>[0],
        inspect: (file: FileHandle) => Promise<Value>,
        signal?: AbortSignal,
      ): Promise<Value> {
        const value = await super.inspectFile(entry, inspect, signal);
        if (entry.path !== "oci-layout") return value;
        failure = finalize(entry.adapterKey, value);
        throw failure;
      }
    }
    const refused: unknown = await inspectLayout(
      root,
      {},
      new FinalizingReader(root),
    ).catch((cause: unknown) => cause);
    expect(failure).toBeDefined();
    expect(refused).toBe(failure);
    expect(failure?.partialObservation).toEqual({
      ...OCI_LAYOUT_SNAPSHOT,
      sha256: createHash("sha256").update(layoutBytes).digest("hex"),
      bytes: layoutBytes.length,
    });
  },
);

it("preserves a reader integrity failure that wraps a blob JSON parse failure", async () => {
  const { root } = await layoutFixture();
  const manifest = await putDocument(root, OCI_MANIFEST, "{not-json\n");
  await writeIndex(root, serializeIndex([manifest]));
  const plainReport = await inspectLayout(root);
  expect(plainReport.findings).toContainEqual(
    malformedFinding("is not valid JSON", manifest.digest),
  );

  class MutatingOnReadReader extends DirectoryArtifactReader {
    override inspectFile<Value>(
      entry: Parameters<DirectoryArtifactReader["inspectFile"]>[0],
      inspect: (file: FileHandle) => Promise<Value>,
      signal?: AbortSignal,
    ): Promise<Value> {
      return super.inspectFile(
        entry,
        async (file) => {
          try {
            return await inspect(file);
          } finally {
            if (entry.path === `blobs/${manifest.digest.replace(":", "/")}`)
              await writeFile(
                blobFile(root, manifest.digest),
                "{mutated-malformed-json\n",
              );
          }
        },
        signal,
      );
    }
  }

  const refused: unknown = await inspectLayout(
    root,
    {},
    new MutatingOnReadReader(root),
  ).catch((cause: unknown) => cause);
  expect(refused).toBeInstanceOf(ArtifactReaderFailure);
  expect(refused).toMatchObject({
    reason: "integrity",
    integrityCheck: "member-identity",
    cause: expect.any(ParseFailureError),
    partialObservation: OCI_LAYOUT_SNAPSHOT,
  });
});

it("keeps the oci-layout snapshot when hashing a referenced blob fails", async () => {
  const { root, layerDigest } = await layoutFixture();
  const nativeOpen = DirectoryArtifactReader.prototype.open;
  const open = vi
    .spyOn(DirectoryArtifactReader.prototype, "open")
    .mockImplementation(async function (
      this: DirectoryArtifactReader,
      ...args: Parameters<DirectoryArtifactReader["open"]>
    ) {
      if (args[0].path === `blobs/${layerDigest.replace(":", "/")}`)
        throw new ArtifactReaderFailure("io", "controlled open failure");
      return nativeOpen.apply(this, args);
    });
  onTestFinished(() => open.mockRestore());
  const primary = primaryAnalysisError(await providerFailure(root));
  expect(primary.partialObservation).toMatchObject(OCI_LAYOUT_SNAPSHOT);
});

const imageConfig = (facts: JsonObject = {}): JsonObject => ({
  architecture: "amd64",
  os: "linux",
  rootfs: { type: "layers", diff_ids: [] },
  ...facts,
});

const sharedLayerLayout = async (
  manifestCount: number,
  layerCount: number,
  configDocument: JsonObject = imageConfig(),
): Promise<string> => {
  const root = await createTestTempDirectory("rea-oci-shared-");
  const config = await putDocument(root, OCI_CONFIG, configDocument);
  const layers = [];
  for (let layer = 0; layer < layerCount; layer += 1)
    layers.push(
      await putDocument(root, `${OCI_LAYER}+gzip`, `shared-layer-${layer}`),
    );
  const manifests = [];
  for (let image = 0; image < manifestCount; image += 1)
    manifests.push(
      await putDocument(root, OCI_MANIFEST, {
        schemaVersion: 2,
        mediaType: OCI_MANIFEST,
        config,
        layers,
        annotations: { "org.opencontainers.image.ref.name": `v${image}` },
      }),
    );
  await writeIndex(root, serializeIndex(manifests));
  await writeLayoutVersion(root);
  return root;
};

it("keeps descriptors of shared layers off the directory-entry budget", async () => {
  const report = await inspectLayout(await sharedLayerLayout(50, 100));
  expect(report.images).toHaveLength(50);
  expect(report.coverage.status).toBe("complete");
  expect(report.coverage.entries_examined).toBeLessThan(200);
});

it("refuses a layout past max_descriptors and names that allowance", async () => {
  const root = await sharedLayerLayout(5, 10);
  const limits = { max_descriptors: 20 };
  const refused = await expectRefusal(
    root,
    { kind: "limit", limit: { name: "max_descriptors", maximum: 20 } },
    limits,
  );
  expect(refused).not.toHaveProperty("failure.limit.required");
  const primary = primaryAnalysisError(await providerFailure(root, limits));
  expect(JSON.stringify(primary)).toContain("max_descriptors");
  expect(primary.partialObservation).toMatchObject(OCI_LAYOUT_SNAPSHOT);
});

const jsonBytesOf = async (root: string, digests: readonly string[]) => {
  let bytes = 0;
  for (const path of [
    join(root, "oci-layout"),
    join(root, "index.json"),
    ...digests.map((digest) => blobFile(root, digest)),
  ])
    bytes += (await stat(path)).size;
  return bytes;
};

it("reads a config shared by many manifests once", async () => {
  const root = await sharedLayerLayout(5, 1);
  const report = await inspectLayout(root);
  expect(report.images).toHaveLength(5);
  const configs = new Set(report.images.map((image) => image.config_digest));
  expect(configs.size).toBe(1);
  const [config] = configs;
  if (typeof config !== "string") throw new Error("Expected one shared config");
  expect(report.coverage.json_bytes_read).toBe(
    await jsonBytesOf(root, [
      ...report.images.map((image) => image.digest),
      config,
    ]),
  );
});

it("counts a malformed config in json_bytes_read", async () => {
  const { root, configDigest, manifestDigest } = await layoutFixture();
  await writeFile(
    blobFile(root, configDigest),
    `{"architecture": "amd64",${" ".repeat(4096)}`,
  );
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    malformedFinding("is not valid JSON", configDigest),
  );
  expect(report.coverage.json_bytes_read).toBe(
    await jsonBytesOf(root, [manifestDigest, configDigest]),
  );
});

const writeDocuments = async (
  root: string,
  mediaType: string,
  documents: readonly unknown[],
): Promise<void> => {
  const entries = [];
  for (const document of documents)
    entries.push(await putDocument(root, mediaType, document));
  await writeIndex(root, serializeIndex(entries));
};

const manifestWith = (members: JsonObject): JsonObject => ({
  schemaVersion: 2,
  mediaType: OCI_MANIFEST,
  config: { ...OCI_EMPTY_CONFIG, digest: ociSha256Digest("{}") },
  layers: [],
  ...members,
});

it("refuses index entry text that accumulates past max_descriptor_bytes", async () => {
  const written = await layoutFixture();
  const { root } = written;
  const entry = manifestDescriptorOf(written);
  await writeDocuments(
    root,
    OCI_INDEX,
    [0, 1, 2].map((index) =>
      serializeIndex([
        { ...entry, annotations: { note: `${index}${"x".repeat(200)}` } },
      ]),
    ),
  );
  await expectDescriptorBytesLimit(root);
  const report = await inspectLayout(root);
  expect(report.indexes).toHaveLength(4);
});

it("refuses accepted layer and config text that accumulates past max_descriptor_bytes", async () => {
  const { root } = await layoutFixture();
  await putOciBlob(root, "{}");
  await writeDocuments(
    root,
    OCI_MANIFEST,
    [0, 1, 2].map((index) => {
      const digest = `sha256:${index}-${"l".repeat(400)}`;
      return manifestWith({
        layers: [{ mediaType: OCI_LAYER, digest, size: 1 }],
      });
    }),
  );
  await expectDescriptorBytesLimit(root);

  await writeDocuments(root, OCI_MANIFEST, [
    manifestWith({
      config: {
        mediaType: "application/octet-stream",
        digest: `sha256:${"c".repeat(1100)}`,
        size: 2,
      },
    }),
  ]);
  await expectDescriptorBytesLimit(root);
});

it("refuses rejected descriptor text that accumulates past max_descriptor_bytes", async () => {
  const written = await layoutFixture();
  const { root } = written;
  await putOciBlob(root, "{}");
  const rejected = (digest: string) => ({
    digest: `sha256:${digest}`,
    size: 1,
  });
  await writeDocuments(
    root,
    OCI_INDEX,
    [0, 1, 2].map((index) =>
      serializeIndex([
        rejected(`${index}-a-${"f".repeat(150)}`),
        rejected(`${index}-b-${"f".repeat(150)}`),
      ]),
    ),
  );
  await expectDescriptorBytesLimit(root);

  await writeIndex(root, {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests: [],
    subject: rejected("s".repeat(1024)),
  });
  await expectDescriptorBytesLimit(root);

  for (const manifest of [
    manifestWith({ config: rejected("c".repeat(1024)) }),
    manifestWith({ layers: [rejected("l".repeat(1024))] }),
  ]) {
    await writeDocuments(root, OCI_MANIFEST, [manifest]);
    await expectDescriptorBytesLimit(root);
  }

  await writeIndex(
    root,
    serializeIndex([manifestDescriptorOf(written), rejected("small")]),
  );
  const report = await inspectLayout(root, { max_descriptor_bytes: 1024 });
  expect(report.findings).toContainEqual(
    malformedFinding(
      "manifests[1] lacks a string mediaType (digest sha256:small)",
    ),
  );
  expect(report.indexes[0]?.entries).toHaveLength(1);
});

const configFactBytes = (image: Record<string, unknown>): number => {
  const {
    digest: _digest,
    media_type: _mediaType,
    config_digest: _configDigest,
    layers: _layers,
    ...facts
  } = image;
  return jsonByteLength(facts);
};

it("refuses a layout whose shared config expands past max_config_bytes", async () => {
  const root = await sharedLayerLayout(5, 1);
  const [image] = (await inspectLayout(root)).images;
  if (image === undefined) throw new Error("expected an image");
  const configBytes = configFactBytes(image);
  const exact = await inspectLayout(root, {
    max_config_bytes: configBytes * 5,
  });
  expect(exact.images).toHaveLength(5);
  await expectConfigBudgetRefusal(root, configBytes * 2);
});

const sparseHistory = (length: number) =>
  imageConfig({ history: Array.from({ length }, () => ({})) });

const EMPTY_RECORD_BYTES = jsonByteLength({
  created: null,
  created_by: null,
  empty_layer: null,
  comment: null,
});

it("keeps each history author separate from the image author and charges its JSON bytes", async () => {
  const author = 'Build "α"\nstep';
  const root = await sharedLayerLayout(
    1,
    0,
    imageConfig({
      author: "image owner",
      history: [
        { author, created_by: "set label", empty_layer: true },
        { author: "", empty_layer: true },
        { empty_layer: true },
      ],
    }),
  );
  const [image] = (await inspectLayout(root)).images;
  if (image === undefined) throw new Error("expected an image");
  expect(image.author).toBe("image owner");
  expect(image.history[0]).toMatchObject({ author, created_by: "set label" });
  expect(image.history[1]).toHaveProperty("author", "");
  expect(image.history[2]).not.toHaveProperty("author");
  const bytes = configFactBytes(image);
  const exact = await inspectLayout(root, { max_config_bytes: bytes });
  expect(exact.images[0]?.history).toEqual(image.history);
  await expectConfigBudgetRefusal(root, bytes - 1);
});

it("charges expanded history records rather than config source bytes", async () => {
  const config = sparseHistory(256);
  const root = await sharedLayerLayout(1, 1, config);
  const [image] = (await inspectLayout(root)).images;
  if (image === undefined) throw new Error("expected an image");
  expect(image.history).toHaveLength(256);
  const factBytes = configFactBytes(image);
  const maximum = Buffer.byteLength(jsonText(config)) * 4;
  expect(factBytes).toBeGreaterThan(maximum);
  await expectConfigBudgetRefusal(root, maximum);
  const exact = await inspectLayout(root, { max_config_bytes: factBytes });
  expect(exact.images[0]?.history).toHaveLength(256);
  await expectConfigBudgetRefusal(root, factBytes - 1);
});

it.each([
  ["history records", sparseHistory(50_000), 4096, EMPTY_RECORD_BYTES],
  [
    "Env bindings",
    imageConfig({
      config: { Env: Array.from({ length: 20_000 }, () => "A") },
    }),
    2048,
    jsonByteLength({ name: "A", value: null }),
  ],
])(
  "refuses expanding %s before building every one",
  async (_name, config, maximum, itemBytes) => {
    const root = await sharedLayerLayout(1, 1, config);
    const refused = await expectConfigBudgetRefusal(root, maximum);
    expect(refused?.maximum).toBe(maximum);
    expect(refused?.reached).toBeGreaterThan(maximum);
    expect(refused?.reached).toBeLessThanOrEqual(maximum + itemBytes + 1);
  },
);

it("charges a second distinct config against the remaining max_config_bytes allowance", async () => {
  const root = await createTestTempDirectory("rea-oci-config-remaining-");
  await writeLayoutVersion(root);
  const first = await putLayerManifest(root, "layer", {
    config: sparseHistory(16),
  });
  const second = await putLayerManifest(root, "layer", {
    config: sparseHistory(10_000),
  });
  await writeIndex(root, serializeIndex([first.descriptor]));
  const firstBytes = configFactBytes((await inspectLayout(root)).images[0]!);
  await writeIndex(root, serializeIndex([first.descriptor, second.descriptor]));
  const refused = await expectConfigBudgetRefusal(root, firstBytes + 1024);
  expect(refused?.maximum).toBe(1024);
  expect(refused?.reached).toBeLessThanOrEqual(1024 + EMPTY_RECORD_BYTES + 1);
});

interface RefusedCharge {
  readonly reached: number;
  readonly maximum: number;
}

const expectConfigBudgetRefusal = async (
  root: string,
  maximum: number,
): Promise<RefusedCharge | undefined> => {
  let refused: RefusedCharge | undefined;
  const limits = { max_config_bytes: maximum };
  const original = Budget.prototype.charge;
  const charges = vi
    .spyOn(Budget.prototype, "charge")
    .mockImplementation(function (this: Budget, amount, exhausted) {
      if (amount > this.remaining)
        refused = { reached: this.used + amount, maximum: this.maximum };
      original.call(this, amount, exhausted);
    });
  try {
    const refusal = await expectRefusal(
      root,
      { kind: "limit", limit: { name: "max_config_bytes", maximum } },
      limits,
    );
    expect(refusal).not.toHaveProperty("failure.limit.required");
  } finally {
    charges.mockRestore();
  }
  const error = JSON.stringify(
    primaryAnalysisError(await providerFailure(root, limits)),
  );
  expect(error).toContain("max_config_bytes");
  expect(error).not.toContain("required_value");
  return refused;
};

const EMPTY_HISTORY_RECORD = {
  created: null,
  created_by: null,
  empty_layer: null,
  comment: null,
};
const LONG_PORT = `${"8".repeat(70)}/tcp`;

const runtime = (members: JsonObject) => (document: JsonObject) => {
  Object.assign(document.config as JsonObject, members);
};

it.each<[string, (document: JsonObject) => void, string[], JsonObject]>([
  [
    "a missing operating system and blank architecture",
    (document) => {
      delete document.os;
      document.architecture = "  ";
    },
    ["lacks nonempty os, architecture."],
    { os: null, architecture: null, user: "nobody" },
  ],
  [
    "a null architecture",
    (document) => {
      document.architecture = null;
    },
    ["lacks nonempty architecture."],
    { architecture: null, user: "nobody" },
  ],
  [
    "invalid rootfs.diff_ids members",
    (document) => {
      document.rootfs = { diff_ids: ["", "sha256:kept", 7, ""] };
    },
    [
      "rootfs.diff_ids has 3 members that are not a nonempty string, first at [0]; they are omitted.",
    ],
    { user: "nobody", rootfs_diff_ids: ["sha256:kept"] },
  ],
  [
    "a non-object config",
    (document) => {
      document.config = [];
    },
    ["config is not a JSON object; its runtime facts are not modeled."],
    {
      user: null,
      env: [],
      entrypoint: null,
      cmd: null,
      rootfs_diff_ids: [expect.any(String)],
      history: expect.arrayContaining([
        expect.objectContaining({ empty_layer: false }),
      ]),
    },
  ],
  [
    "a non-object rootfs",
    (document) => {
      document.rootfs = [];
    },
    ["rootfs is not a JSON object; its diff IDs are not modeled."],
    {
      user: "nobody",
      entrypoint: ["/bin/sh"],
      cmd: ["-c", "true"],
      rootfs_diff_ids: [],
      history: expect.arrayContaining([
        expect.objectContaining({ empty_layer: false }),
      ]),
    },
  ],
  [
    "a rootfs type other than layers",
    (document) => {
      document.rootfs = { type: "overlayfs", diff_ids: ["sha256:kept"] };
    },
    ['rootfs.type "overlayfs" is not "layers"; its diff IDs are not modeled.'],
    { user: "nobody", rootfs_diff_ids: [] },
  ],
  [
    "a rootfs type with a long custom name",
    (document) => {
      document.rootfs = { type: "x".repeat(40), diff_ids: ["sha256:kept"] };
    },
    [
      'rootfs.type (a 40-character string) is not "layers"; its diff IDs are not modeled.',
    ],
    { user: "nobody", rootfs_diff_ids: [] },
  ],
  [
    "a rootfs type expressed as an object",
    (document) => {
      document.rootfs = {
        type: { filesystem: "layers" },
        diff_ids: ["sha256:kept"],
      };
    },
    ['rootfs.type (an object) is not "layers"; its diff IDs are not modeled.'],
    { user: "nobody", rootfs_diff_ids: [] },
  ],
  [
    "malformed leaf fields",
    (document) => {
      document.created = 7;
      runtime({
        Env: "A=1",
        Cmd: ["/bin/sh", false],
        WorkingDir: ["/srv"],
        Labels: { team: "core", build: 3 },
        ExposedPorts: ["80/tcp"],
      })(document);
    },
    [
      "created is not a string; it is not modeled.",
      "config.Env is not an array; it is not modeled.",
      "config.Cmd is not an array of strings; it is not modeled.",
      "config.WorkingDir is not a string; it is not modeled.",
      "config.ExposedPorts is not a JSON object; it is not modeled.",
      "config.Labels has 1 value that is not a string; it is omitted.",
    ],
    {
      created: null,
      user: "nobody",
      env: [],
      entrypoint: ["/bin/sh"],
      cmd: null,
      working_dir: null,
      exposed_ports: [],
      labels: [{ name: "team", value: "core" }],
    },
  ],
  [
    "Env members that name nothing",
    runtime({ Env: ["A=1", 2, "=x", "B"] }),
    [
      "config.Env has 2 members that are not a named string, first at [1]; they are omitted.",
    ],
    {
      env: [
        { name: "A", value: "1" },
        { name: "B", value: null },
      ],
    },
  ],
  [
    "history members that are not objects",
    (document) => {
      document.history = [
        false,
        { created_by: "RUN true", empty_layer: false },
        3,
      ];
    },
    [
      "history has 2 members that are not a JSON object, first at [0]; they are omitted.",
    ],
    { history: [expect.objectContaining({ created_by: "RUN true" })] },
  ],
  [
    "malformed history record fields",
    (document) => {
      document.history = [
        { created_by: 7, author: 42, empty_layer: "false", comment: "kept" },
      ];
    },
    [
      "history has 1 member whose created_by is not a string, first at [0]; it is not modeled.",
      "history has 1 member whose author is not a string, first at [0]; it is not modeled.",
      "history has 1 member whose empty_layer is not a boolean, first at [0]; it is not modeled.",
    ],
    { history: [{ ...EMPTY_HISTORY_RECORD, comment: "kept" }] },
  ],
  [
    "null history record fields",
    (document) => {
      document.history = [EMPTY_HISTORY_RECORD];
    },
    [],
    { history: [EMPTY_HISTORY_RECORD] },
  ],
  [
    "a non-array history",
    (document) => {
      document.history = { created_by: "RUN true" };
    },
    ["history is not an array; it is not modeled."],
    { user: "nobody", history: [] },
  ],
  [
    "null leaf fields",
    runtime({ Env: null, Entrypoint: null, Cmd: null, Labels: null }),
    [],
    { user: "nobody", env: [], entrypoint: null, cmd: null, labels: [] },
  ],
  [
    "a null config",
    (document) => {
      document.config = null;
    },
    [],
    {
      user: null,
      env: [],
      entrypoint: null,
      cmd: null,
      rootfs_diff_ids: [expect.any(String)],
    },
  ],
  [
    "conflicting config field spellings",
    runtime({ user: "root" }),
    [
      "config.User and config.user declare different values; the parsed value is ambiguous.",
    ],
    { user: "nobody" },
  ],
  [
    "conflicting history field spellings",
    (document) => {
      (document.history as JsonObject[])[0]!.createdBy = "/bin/other";
    },
    [
      "history has 1 member declaring conflicting created_by and createdBy values, first at [0]; the parsed value is ambiguous.",
    ],
    { user: "nobody" },
  ],
  [
    "absent config and rootfs",
    (document) => {
      delete document.config;
      delete document.rootfs;
    },
    [],
    { user: null, rootfs_diff_ids: [] },
  ],
  [
    "a null rootfs",
    (document) => {
      document.rootfs = null;
    },
    ["rootfs is not a JSON object; its diff IDs are not modeled."],
    { user: "nobody", rootfs_diff_ids: [] },
  ],
  [
    "empty and non-object key values",
    runtime({
      ExposedPorts: { "": null, [LONG_PORT]: null, "80/tcp": "open" },
      Volumes: { "": {}, "/a": [], "/b": {} },
    }),
    [
      "config.ExposedPorts has an empty key; it is omitted.",
      "config.ExposedPorts has 2 members whose value is not a JSON object, first at (a 74-character name); they are kept as declared.",
      "config.Volumes has an empty key; it is omitted.",
      'config.Volumes has 1 member whose value is not a JSON object, first at "/a"; it is kept as declared.',
    ],
    { exposed_ports: [LONG_PORT, "80/tcp"], volumes: ["/a", "/b"] },
  ],
])(
  "reports %s in a config and keeps the readable facts",
  async (_name, edit, defects, facts) => {
    const { root, configDigest, layerDigest } = await layoutWithConfig(edit);
    const report = await inspectLayout(root);
    expect(report.findings).toEqual(
      defects.map((defect) => ({
        kind: "malformed_blob_json",
        digest: configDigest,
        path: null,
        message: `Config ${configDigest} ${defect}`,
      })),
    );
    expect(report.images[0]).toMatchObject({
      architecture: "amd64",
      os: "linux",
      layers: [expect.objectContaining({ digest: layerDigest })],
      ...facts,
    });
    expect(report.coverage.status).toBe(
      defects.length === 0 ? "complete" : "partial",
    );
  },
);

it("keeps created_by when history field spellings conflict", async () => {
  const { root, configDigest } = await layoutWithConfig((document) => {
    (document.history as JsonObject[])[0]!.createdBy = "/bin/other";
  });
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual({
    kind: "malformed_blob_json",
    digest: configDigest,
    path: null,
    message: expect.stringContaining(
      "history has 1 member declaring conflicting created_by and createdBy values, first at [0]; the parsed value is ambiguous.",
    ),
  });
  expect(report.images[0]?.history?.[0]?.created_by).toBe(
    "/bin/sh -c #(nop) ADD layer",
  );
});

it("reports conflicting aliases in deeply nested config values", async () => {
  const nested = (leaf: string): unknown => {
    let value: unknown = leaf;
    for (let depth = 0; depth < 1_000; depth += 1) value = [value];
    return value;
  };
  const { root, configDigest } = await layoutWithConfig(
    runtime({ User: nested("first"), user: nested("second") }),
  );
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual({
    kind: "malformed_blob_json",
    digest: configDigest,
    path: null,
    message: expect.stringContaining(
      "config.User and config.user declare different values; the parsed value is ambiguous.",
    ),
  });
  expect(report.images[0]?.user).toBeNull();
});

it("reports empty annotation and label keys as written", async () => {
  const { root } = await layoutFixture({
    config: { labels: { "": "label-value" } },
    extraIndexAnnotations: { "": "annotation-value" },
  });
  const report = await inspectLayout(root);
  expect(report.indexes[0]?.entries[0]?.annotations).toContainEqual({
    name: "",
    value: "annotation-value",
  });
  expect(report.images[0]?.labels).toEqual([
    { name: "", value: "label-value" },
  ]);
  expect(report.coverage.status).toBe("complete");
});

it("reports a manifest without a config as damaged", async () => {
  const { root, manifestDigest } = await layoutFixture();
  const orphan = await putOciBlob(root, "unknown-reference-status");
  const manifest = await putDocument(
    root,
    OCI_MANIFEST,
    manifestWith({ config: undefined }),
  );
  await editIndex(root, ({ manifests }) => manifests.push(manifest));
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([
    malformedFinding(
      `Manifest ${manifest.digest} lacks a config descriptor; the config is not modeled.`,
      manifest.digest,
    ),
  ]);
  expect(
    report.images.map((image) => [image.digest, image.config_digest]),
  ).toEqual([
    [manifestDigest, expect.any(String)],
    [manifest.digest, null],
  ]);
  expect(blobRow(report, orphan)?.referenced).toBeNull();
  expect(report.coverage.status).toBe("partial");
});

it("describes an unusable descriptor size without serializing it", async () => {
  const { root } = await layoutFixture();
  const marker = "do-not-echo-".repeat(1000);
  await editIndex(root, ({ manifests }, entry) =>
    manifests.push(
      { ...entry, size: [marker, { nested: [marker] }] },
      { ...entry, size: { value: marker } },
      { ...entry, size: marker },
    ),
  );
  const report = await inspectLayout(root);
  const messages = findingMessages(report);
  expect(messages).toEqual([
    expect.stringContaining("size (an array of 2 items) is not"),
    expect.stringContaining("size (an object) is not"),
    expect.stringContaining(
      `size (a ${String(marker.length)}-character string) is not`,
    ),
  ]);
  for (const message of messages) {
    expect(message).not.toContain("do-not-echo");
    expect(message.length).toBeLessThan(300);
  }
});

it("reports invalid layer annotations without retaining valid pairs", async () => {
  const { root } = await layoutWithLayer((layer) => {
    layer.annotations = { large: "a".repeat(2048), invalid: 1 };
  });
  const report = await inspectLayout(root, { max_descriptor_bytes: 1024 });
  expect(report.images[0]?.layers).toHaveLength(1);
  expect(report.findings).toContainEqual(
    malformedFinding("layers[0] annotations has 1 value"),
  );
});

it("diagnoses a manifest whose own mediaType conflicts with its descriptor", async () => {
  const { root, manifestDigest: digest } = await layoutWithManifest(
    (manifest) => {
      manifest.mediaType = OCI_INDEX;
    },
  );
  const stray = await putOciBlob(root, "stray");
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([
    malformedFinding(JSON.stringify(OCI_INDEX), digest),
  ]);
  expect(report.images).toEqual([
    expect.objectContaining({
      digest,
      media_type: OCI_MANIFEST,
      architecture: "amd64",
      layers: [expect.objectContaining({ present: true })],
    }),
  ]);
  expect(blobRow(report, stray)?.referenced).toBeNull();
  expect(report.limitations.join("\n")).toContain(
    "reference graph was not fully examined",
  );
});

it("diagnoses a manifest that declares an unknown media type", async () => {
  const { root, manifestDigest: digest } = await layoutWithManifest(
    (manifest) => {
      manifest.mediaType = UNKNOWN_TYPE;
    },
  );
  const stray = await putOciBlob(root, "stray");
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([
    expect.objectContaining({ kind: "unknown_media_type", digest }),
  ]);
  expect(report.images).toHaveLength(1);
  expect(blobRow(report, stray)?.referenced).toBeNull();
});

it.each([
  ["manifests", OCI_MANIFEST, manifestWith({})],
  ["nested indexes", OCI_INDEX, { schemaVersion: 2, manifests: [] }],
])(
  "refuses unknown media types declared by %s that accumulate past max_descriptor_bytes",
  async (_name, mediaType, document) => {
    const { root } = await layoutFixture();
    await putOciBlob(root, "{}");
    await writeDocuments(
      root,
      mediaType,
      [0, 1, 2].map((index) => ({
        ...document,
        mediaType: `${UNKNOWN_TYPE}.${index}.${"m".repeat(400)}`,
      })),
    );
    await expectDescriptorBytesLimit(root);
  },
);

it("accepts a referenced manifest that omits its optional mediaType", async () => {
  const { root, manifestDigest: digest } = await layoutWithManifest(
    (manifest) => {
      delete manifest.mediaType;
    },
  );
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([]);
  expect(report.images).toEqual([
    expect.objectContaining({ digest, media_type: OCI_MANIFEST }),
  ]);
});

it("diagnoses a nested index whose own mediaType conflicts with its descriptor", async () => {
  const written = await layoutFixture();
  const { root, manifestDigest } = written;
  const stray = await putOciBlob(root, "stray");
  const nested = await putDocument(root, OCI_INDEX, {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    config: { mediaType: OCI_CONFIG, digest: stray, size: 5 },
    manifests: [manifestDescriptorOf(written)],
  });
  await writeIndex(root, serializeIndex([nested]));
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([
    malformedFinding(JSON.stringify(OCI_MANIFEST), nested.digest),
  ]);
  expect(report.indexes).toContainEqual(
    expect.objectContaining({
      digest: nested.digest,
      media_type: OCI_INDEX,
      depth: 1,
    }),
  );
  expect(report.images).toEqual([
    expect.objectContaining({ digest: manifestDigest }),
  ]);
  expect(blobRow(report, stray)?.referenced).toBeNull();
});

it("keeps unreferenced blobs definite when the declared type is the same document kind", async () => {
  const { root } = await layoutWithManifest((manifest) => {
    manifest.mediaType = DOCKER_MANIFEST;
  });
  const digest = await putOciBlob(root, "stray");
  const report = await inspectLayout(root);
  expect(report.findings).toContainEqual(
    expect.objectContaining({ kind: "unreferenced_blob", digest }),
  );
  expect(blobRow(report, digest)?.referenced).toBe(false);
});

const declarationConflict = (admitted: string, digest: string) =>
  malformedFinding(
    `conflicts with its descriptor media type ${JSON.stringify(admitted)}`,
    digest,
  );

it.each([
  ["OCI first", [OCI_MANIFEST, DOCKER_MANIFEST]],
  ["Docker first", [DOCKER_MANIFEST, OCI_MANIFEST]],
])(
  "checks every media type a repeated manifest reference admits, %s",
  async (_name, order) => {
    const { root, manifestDigest } = await layoutFixture();
    await editIndex(root, (index, entry) => {
      index.manifests = order.map((mediaType) => ({ ...entry, mediaType }));
    });
    const report = await inspectLayout(root);
    expect(report.findings).toEqual([
      declarationConflict(DOCKER_MANIFEST, manifestDigest),
    ]);
    expect(report.images).toHaveLength(1);
  },
);

it("checks every media type a repeated nested index reference admits", async () => {
  const written = await layoutFixture();
  const { root, manifestDigest } = written;
  const nested = await putIndex(root, [manifestDescriptorOf(written)]);
  await writeIndex(
    root,
    serializeIndex([nested, { ...nested, mediaType: DOCKER_MANIFEST_LIST }]),
  );
  const report = await inspectLayout(root);
  expect(report.findings).toEqual([
    declarationConflict(DOCKER_MANIFEST_LIST, nested.digest),
  ]);
  expect(report.images).toEqual([
    expect.objectContaining({ digest: manifestDigest }),
  ]);
});

it("does not keep rejected non-string manifest declarations alive during the walk", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const MANIFESTS = 10;
  const { root, manifestDigest } = await layoutFixture();
  const manifest = await readBlob(root, manifestDigest);
  await writeDocuments(
    root,
    OCI_MANIFEST,
    Array.from({ length: MANIFESTS }, (_value, at) => ({
      ...manifest,
      mediaType: { padding: `${"p".repeat(900_000)}${String(at)}` },
    })),
  );
  let peak = 0;
  class SamplingReader extends DirectoryArtifactReader {
    override async open(
      ...args: Parameters<DirectoryArtifactReader["open"]>
    ): ReturnType<DirectoryArtifactReader["open"]> {
      gc();
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      return super.open(...args);
    }
  }
  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  const report = await inspectLayout(root, {}, new SamplingReader(root));
  expect(
    findingMessages(report).filter((message) =>
      message.includes("mediaType is not a string"),
    ),
  ).toHaveLength(MANIFESTS);
  expect(peak).toBeGreaterThan(0);
  expect(peak - before).toBeLessThan(5 << 20);
});

it.each([
  [OCI_MANIFEST, "malformed_blob_json", null],
  [UNKNOWN_TYPE, "unknown_media_type", null],
  [DOCKER_MANIFEST_LIST, "unreferenced_blob", false],
] as const)(
  "checks a root index.json that declares %s against the index document kind",
  async (mediaType, kind, referenced) => {
    const { root } = await layoutFixture();
    const stray = await putDocument(root, OCI_CONFIG, "{}");
    await writeIndex(root, {
      schemaVersion: 2,
      mediaType,
      manifests: [],
      config: stray,
    });
    const report = await inspectLayout(root);
    expect(new Set(findingKinds(report))).toEqual(new Set([kind]));
    if (kind === "malformed_blob_json")
      expect(findingMessages(report)).toEqual([
        expect.stringContaining("conflicts with its descriptor media type"),
      ]);
    expect(report.coverage.status).toBe(
      referenced === null ? "partial" : "complete",
    );
    expect(blobRow(report, stray.digest)?.referenced).toBe(referenced);
  },
);
