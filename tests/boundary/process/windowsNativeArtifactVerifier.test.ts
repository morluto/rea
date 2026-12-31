import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  cp,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { parse } from "@babel/parser";
import { expect } from "vitest";
import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { windowsDelayImportFixture } from "../../fixtures/windowsNativeArtifact.js";

const repository = fileURLToPath(new URL("../../..", import.meta.url));

const copyModuleGraph = async (root: string, entry: string): Promise<void> => {
  const pending = [join(repository, entry)];
  const copied = new Set<string>();
  while (pending.length > 0) {
    const source = pending.pop();
    if (source === undefined || copied.has(source)) continue;
    copied.add(source);
    const output = join(root, relative(repository, source));
    const text = await readFile(source, "utf8");
    await mkdir(dirname(output), { recursive: true });
    await copyFile(source, output);
    for (const node of parse(text, {
      sourceType: "module",
      plugins: ["typescript"],
    }).program.body) {
      if (
        node.type !== "ImportDeclaration" &&
        node.type !== "ExportNamedDeclaration" &&
        node.type !== "ExportAllDeclaration"
      )
        continue;
      const specifier = node.source?.value;
      if (!specifier?.startsWith(".")) continue;
      let dependency = resolve(dirname(source), specifier);
      try {
        await access(dependency);
      } catch (cause) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT" &&
          dependency.endsWith(".js") &&
          source.endsWith(".ts")
        )
          dependency = dependency.slice(0, -3) + ".ts";
        else throw cause;
      }
      pending.push(dependency);
    }
  }
};

const prepareVerifier = async (
  mode: "preinstall source" | "packed source-free",
  processes: TestProcesses,
) => {
  const root = await createTestTempDirectory("rea-native-artifact-verifier-");
  await mkdir(join(root, "scripts"), { recursive: true });
  await copyFile(
    join(repository, "scripts/verify-windows-native-artifact.mjs"),
    join(root, "scripts/verify-windows-native-artifact.mjs"),
  );
  if (mode === "preinstall source")
    await copyModuleGraph(root, "scripts/lib/verifier-source-loader.mjs");
  await copyModuleGraph(
    root,
    mode === "preinstall source"
      ? "src/domain/windowsNativeArtifact.ts"
      : "dist/domain/windowsNativeArtifact.js",
  );
  await expect(access(join(root, "node_modules"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  if (mode === "packed source-free") {
    await expect(access(join(root, "src"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      access(join(root, "scripts/lib/verifier-source-loader.mjs")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ type: "module", version: "1.0.0" }),
  );
  const artifactRoot = join(root, "native/windows/build");
  await mkdir(artifactRoot, { recursive: true });
  const fixture = windowsDelayImportFixture();
  const { bytes, manifest } = fixture;
  const manifestPath = join(artifactRoot, "manifest.json");
  const writeArtifact = async (artifact = bytes) => {
    manifest.artifactSha256 = createHash("sha256")
      .update(artifact)
      .digest("hex");
    await writeFile(join(artifactRoot, manifest.artifact), artifact);
    await writeFile(manifestPath, JSON.stringify(manifest));
  };
  const run = (...args: string[]) =>
    processes.run(
      process.execPath,
      [join(root, "scripts/verify-windows-native-artifact.mjs"), ...args],
      { cwd: root },
    );
  return { ...fixture, root, run, writeArtifact, manifestPath };
};

for (const mode of ["preinstall source", "packed source-free"] as const) {
  processTest(
    `reports recovery and the filesystem cause for a missing addon from ${mode}`,
    async ({ processes }) => {
      const { run, manifestPath, manifest } = await prepareVerifier(
        mode,
        processes,
      );
      await writeFile(manifestPath, JSON.stringify(manifest));
      const missing = await run();
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain(
        `native/windows/build/${manifest.artifact}`,
      );
      expect(missing.stderr).toContain("npm run build:windows-native");
      expect(missing.stderr).toContain("[cause]:");
      expect(missing.stderr).toContain("code: 'ENOENT'");
      expect(missing.stderr).toContain("syscall: 'open'");
      expect(missing.stderr).toContain(
        `path: ${inspect(join(dirname(manifestPath), manifest.artifact))}`,
      );
    },
  );

  processTest(
    `preserves malformed manifest failures from ${mode}`,
    async ({ processes }) => {
      const { run, manifestPath } = await prepareVerifier(mode, processes);
      await writeFile(manifestPath, "{");
      const malformed = await run();
      expect(malformed.exitCode).not.toBe(0);
      expect(malformed.stdout).toBe("");
      expect(malformed.stderr).toContain("SyntaxError:");
      expect(malformed.stderr).not.toContain("npm run build:windows-native");
      expect(malformed.stderr).not.toContain("[cause]:");
    },
  );

  processTest.skipIf(process.platform === "freebsd")(
    `preserves non-ENOENT read failures from ${mode}`,
    async ({ processes }) => {
      const { run, manifestPath, manifest } = await prepareVerifier(
        mode,
        processes,
      );
      await writeFile(manifestPath, JSON.stringify(manifest));
      await mkdir(join(dirname(manifestPath), manifest.artifact));
      const unreadable = await run();
      expect(unreadable.exitCode).not.toBe(0);
      expect(unreadable.stdout).toBe("");
      expect(unreadable.stderr).toContain("code: 'EISDIR'");
      expect(unreadable.stderr).not.toContain("npm run build:windows-native");
      expect(unreadable.stderr).not.toContain("[cause]:");
    },
  );

  processTest(
    `compares a rebuilt addon with a separate release manifest from ${mode}`,
    async ({ processes }) => {
      const {
        root,
        run,
        manifestPath,
        writeArtifact,
        manifest,
        bytes,
        section,
        descriptors,
      } = await prepareVerifier(mode, processes);
      const missing = await run();
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain("native/windows/build/manifest.json");
      expect(missing.stderr).toContain("npm run build:windows-native");
      expect(missing.stderr).toContain("[cause]:");
      expect(missing.stderr).toContain("code: 'ENOENT'");
      expect(missing.stderr).toContain("syscall: 'open'");
      expect(missing.stderr).toContain(`path: ${inspect(manifestPath)}`);
      await writeArtifact();
      const valid = await run();
      expect(valid.exitCode, valid.stderr).toBe(0);
      expect(JSON.parse(valid.stdout)).toEqual({
        ok: true,
        ...manifest,
        artifactBytes: bytes.length,
      });
      const reference = "release manifest.json";
      const compare = () => run("--reference-manifest", reference);
      const writeReference = (packageVersion: string) =>
        writeFile(
          join(root, reference),
          JSON.stringify({ ...manifest, packageVersion }),
        );
      await writeReference("1.0.0");
      const match = await compare();
      expect(match.exitCode, match.stderr).toBe(0);
      expect(JSON.parse(match.stdout)).toEqual({
        ...JSON.parse(valid.stdout),
        referenceManifestMatches: true,
      });
      const repeated = await run(
        "--reference-manifest",
        reference,
        "--reference-manifest",
        reference,
      );
      expect(repeated.exitCode).not.toBe(0);
      expect(repeated.stderr).toContain("Pass --reference-manifest once");
      await writeReference("1.1.0");
      const stale = await compare();
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stderr).toContain("another REA version");
      await writeReference("1.0.0");
      const publishedDigest = manifest.artifactSha256;
      bytes.writeUInt32LE(200, section + 8);
      bytes.writeUInt32LE(0x10c0, descriptors + 8);
      await writeArtifact();
      const mismatch = await compare();
      expect(mismatch.exitCode).not.toBe(0);
      expect(mismatch.stdout).toBe("");
      expect(mismatch.stderr).toContain(publishedDigest);
      expect(mismatch.stderr).toContain(manifest.artifactSha256);
      await writeFile(
        manifestPath,
        JSON.stringify({ ...manifest, extra: true }),
      );
      const invalid = await compare();
      expect(invalid.exitCode).not.toBe(0);
      expect(invalid.stderr).toContain("missing or unknown fields");

      bytes.writeUInt32LE(1, descriptors + 20);
      await writeArtifact();
      const refused = await run();
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain(
        "unsupported bound/unload/timestamp delay-import fields",
      );
    },
  );
}

const prepareNativeBuild = async () => {
  const root = await createTestTempDirectory("rea-native-build-");
  const entry = "scripts/build-windows-native.mjs";
  await copyModuleGraph(root, entry);
  await copyModuleGraph(root, "src/domain/windowsNativeArtifact.ts");
  await writeFile(
    join(root, "package.json"),
    '{"type":"module","version":"1.0.0"}',
  );

  const cache = join(root, ".cache", "rea-windows-native");
  const bin = join(root, "bin");
  await mkdir(cache, { recursive: true });
  await mkdir(bin);
  const env = {
    ...process.env,
    HOME: root,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
  return { root, entry: join(root, entry), cache, bin, env };
};

processTest.skipIf(process.platform !== "linux")(
  "links both Windows addons with checkout-independent output paths",
  async ({ processes }) => {
    const { root, entry, bin, env } = await prepareNativeBuild();
    const headers = join(root, ".cache/node-gyp/22.19.0/include/node");
    await mkdir(headers, { recursive: true });
    await writeFile(join(headers, "node_api.h"), "");
    const sources = "native/windows/src";
    await cp(join(repository, sources), join(root, sources), {
      recursive: true,
    });
    await writeFile(
      join(root, "compiled.node"),
      windowsDelayImportFixture().bytes,
    );
    await writeFile(
      join(bin, "x86_64-w64-mingw32-dlltool"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "x86_64-w64-mingw32-g++"),
      `#!/bin/sh
[ "$1" = "--version" ] && exit 0
while [ "$#" -gt 1 ] && [ "$1" != "-o" ]; do shift; done
echo "$2" > link-output
exec cp compiled.node "$2"
`,
      { mode: 0o755 },
    );
    for (const [args, directory] of [
      [[], "native/windows/build"],
      [["--inspection-fixture"], ".cache/windows-native-inspection-fixture"],
    ] as const) {
      const result = await processes.run(process.execPath, [entry, ...args], {
        cwd: bin,
        env,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect((await readFile(join(root, "link-output"), "utf8")).trim()).toBe(
        join(directory, "rea-windows-x64.node"),
      );
    }
  },
);

processTest.skipIf(process.platform !== "linux")(
  "repairs an invalid Node header cache with a verified download",
  async ({ processes }) => {
    const { root, entry, cache, bin, env } = await prepareNativeBuild();
    const name = "node-v22.19.0-headers.tar.gz";
    const archive = join(cache, name);
    const validBytes = "verified header archive fixture";
    const digest = createHash("sha256").update(validBytes).digest("hex");
    await writeFile(archive, "interrupted download");
    await writeFile(
      join(bin, "x86_64-w64-mingw32-g++"),
      "#!/bin/sh\nexit 0\n",
      {
        mode: 0o755,
      },
    );
    await writeFile(
      join(bin, "tar"),
      '#!/bin/sh\nprintf "extraction received: " >&2\ncat "$2" >&2\nexit 1\n',
      { mode: 0o755 },
    );

    const preload = join(root, "registry-fixture.mjs");
    await writeFile(
      preload,
      `globalThis.fetch = async (url) => {
        if (url.endsWith("/SHASUMS256.txt")) return new Response(${JSON.stringify(`${digest}  ${name}\n`)});
        if (url.endsWith(${JSON.stringify(`/${name}`)})) return new Response(process.env.HEADER_DOWNLOAD);
        throw new Error("Unexpected fetch: " + url);
      };\n`,
    );
    const run = (download: string) =>
      processes.run(process.execPath, ["--import", preload, entry], {
        cwd: root,
        env: { ...env, HEADER_DOWNLOAD: download },
      });

    const invalid = await run("bad upstream content");
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stderr).toContain("SHA-256 mismatch");
    expect(invalid.stderr).not.toContain("extraction received");
    expect(await readFile(archive, "utf8")).toBe("interrupted download");

    const repaired = await run(validBytes);
    expect(repaired.stderr).toContain(`extraction received: ${validBytes}`);
    expect(await readFile(archive, "utf8")).toBe(validBytes);

    const cached = await run("bad upstream content");
    expect(cached.stderr).toContain(`extraction received: ${validBytes}`);
  },
);
