import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rmdir,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";

import { ghidraBridgeBundleCacheDirectory } from "../../../../src/filesystem/cacheDirectory.js";
import { GhidraBridgeBundleCache } from "../../../../src/ghidra/GhidraBridgeBundleCache.js";
import { createTestArtifactResourceScope } from "../../../fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const CLASSES = {
  "ReaGhidraBridge.class": "bridge bytes",
  "ReaGhidraBridge$Inner.class": "inner bytes",
  "ReaGhidraExtensions.class": "extension bytes",
  "META-INF/MANIFEST.MF": "Manifest-Version: 1.0\n",
};

const RELEASE = "ghidra_12.2_PUBLIC";
const osgi = (configRoot: string) =>
  join(configRoot, "analyst-ghidra", RELEASE, "osgi");

describe.skipIf(process.platform === "win32")(
  "Ghidra bridge bundle cache",
  () => {
    let root: string;
    let cacheRoot: string;
    let environment: NodeJS.ProcessEnv;
    let sessions = 0;

    const file = (...parts: string[]) => join(root, ...parts);
    const write = async (path: string, content: string) => {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, content);
    };
    const session = async () => {
      const configRoot = file("sessions", String(sessions++), "config");
      await mkdir(join(configRoot, "ghidra", RELEASE), { recursive: true });
      return {
        installRoot: file("ghidra"),
        javaHome: file("jdk"),
        bridgeDirectory: file("bridge"),
        configRoot,
        configurationDirectoryName: RELEASE,
      };
    };
    const compile = async (
      configRoot: string,
      classes: Readonly<Record<string, string>> = CLASSES,
    ) => {
      for (const [name, content] of Object.entries(classes))
        await write(
          join(osgi(configRoot), "compiled-bundles", "e706afa5", name),
          content,
        );
    };
    const restored = async (configRoot: string) => {
      const directory = join(osgi(configRoot), "compiled-bundles", "e706afa5");
      const names = await readdir(directory).catch(() => undefined);
      if (names === undefined) return undefined;
      return Object.fromEntries(
        await Promise.all(
          Object.keys(CLASSES).map(async (name) => [
            name,
            await readFile(join(directory, name), "utf8"),
          ]),
        ),
      );
    };
    const open = async () => {
      const input = await session();
      const publish = await new GhidraBridgeBundleCache(environment).restore(
        input,
        createTestArtifactResourceScope(),
      );
      return { input, publish };
    };
    const publishFirst = async () => {
      const { input, publish } = await open();
      await compile(input.configRoot);
      expect(publish).toBeTypeOf("function");
      await publish?.(new AbortController().signal);
    };
    const onlyEntry = async () => {
      const names = await readdir(cacheRoot);
      expect(names).toHaveLength(1);
      return join(cacheRoot, names[0]!);
    };

    beforeEach(async () => {
      root = await createTestTempDirectory("rea-ghidra-bundles-");
      environment = { HOME: root, XDG_CACHE_HOME: file("cache") };
      cacheRoot = ghidraBridgeBundleCacheDirectory(
        environment,
        process.platform,
      );
      await write(file("ghidra/Ghidra/application.properties"), "version=1");
      await write(file("ghidra/Ghidra/Features/Base/lib/Base.jar"), "jar");
      await write(file("jdk/release"), "JAVA_VERSION=25");
      await write(file("jdk/lib/modules"), "modules");
      await write(file("bridge/ReaGhidraBridge.java"), "class A {}");
      await write(file("bridge/ReaGhidraExtensions.java"), "class B {}");
    });

    it("gives a later session the classes an earlier session compiled", async () => {
      await publishFirst();
      expect((await stat(await onlyEntry())).mode & 0o777).toBe(0o600);
      const { input, publish } = await open();
      expect(publish).toBeUndefined();
      expect(await restored(input.configRoot)).toEqual(CLASSES);
      expect(await readdir(osgi(input.configRoot))).toEqual([
        "compiled-bundles",
      ]);
    });

    it.each([
      ["a bridge source", "bridge/ReaGhidraBridge.java"],
      ["an added bridge source", "bridge/ReaGhidraAdded.java"],
      ["a Ghidra library", "ghidra/Ghidra/Features/Base/lib/Base.jar"],
      ["the Ghidra release", "ghidra/Ghidra/application.properties"],
      ["the JDK release", "jdk/release"],
      ["the JDK modules", "jdk/lib/modules"],
    ])("compiles again after %s changes", async (_label, path) => {
      await publishFirst();
      await write(file(path), "changed content");
      const { input, publish } = await open();
      expect(await restored(input.configRoot)).toBeUndefined();
      expect(publish).toBeTypeOf("function");
    });

    it("does not keep classes from a source that changed while they compiled", async () => {
      const { input, publish } = await open();
      await compile(input.configRoot);
      await write(file("bridge/ReaGhidraBridge.java"), "class Changed {}");
      await publish?.(new AbortController().signal);
      expect(await readdir(cacheRoot)).toEqual([]);
    });

    it("does not keep a bundle in which a source failed to compile", async () => {
      const { input, publish } = await open();
      await compile(input.configRoot, { "ReaGhidraBridge.class": "bridge" });
      await publish?.(new AbortController().signal);
      expect(await readdir(cacheRoot)).toEqual([]);
    });

    it("replaces a damaged entry", async () => {
      await publishFirst();
      await truncate(await onlyEntry(), 40);
      const { input, publish } = await open();
      expect(await restored(input.configRoot)).toBeUndefined();
      await compile(input.configRoot);
      await publish?.(new AbortController().signal);
      expect(await restored((await open()).input.configRoot)).toEqual(CLASSES);
    });

    it("refuses an entry that names a file outside its bundle", async () => {
      await publishFirst();
      const path = await onlyEntry();
      const entry = JSON.parse(gunzipSync(await readFile(path)).toString()) as {
        files: { path: string }[];
      };
      entry.files[0]!.path = "../../escaped.class";
      await writeFile(path, gzipSync(JSON.stringify(entry)));
      const { input } = await open();
      await expect(readdir(osgi(input.configRoot))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("refuses an entry that names a directory outside the session", async () => {
      await publishFirst();
      const path = await onlyEntry();
      const entry = JSON.parse(gunzipSync(await readFile(path)).toString()) as {
        settings: string;
      };
      entry.settings = "..";
      await writeFile(path, gzipSync(JSON.stringify(entry)));
      const { input } = await open();
      expect(await readdir(join(input.configRoot, ".."))).toEqual(["config"]);
    });

    it("refuses entries other accounts could have written", async () => {
      await publishFirst();
      const path = await onlyEntry();
      await chmod(path, 0o666);
      expect(await restored((await open()).input.configRoot)).toBeUndefined();
      await chmod(path, 0o600);
      await chmod(cacheRoot, 0o777);
      const refused = await open();
      expect(refused.publish).toBeUndefined();
      expect(await restored(refused.input.configRoot)).toBeUndefined();
    });

    it("refuses a cache directory that is a link", async () => {
      await mkdir(file("elsewhere"));
      await mkdir(join(cacheRoot, ".."), { recursive: true });
      await symlink(file("elsewhere"), cacheRoot);
      expect((await open()).publish).toBeUndefined();
      expect(await readdir(file("elsewhere"))).toEqual([]);
    });

    it("does not follow a cache directory replaced during startup", async () => {
      const { input, publish } = await open();
      await compile(input.configRoot);
      expect(publish).toBeTypeOf("function");
      const names = Array.from({ length: 9 }, (_, index) => `kept-${index}`);
      for (const name of names) await write(file("elsewhere", name), name);
      await rmdir(cacheRoot);
      await symlink(file("elsewhere"), cacheRoot);
      await publish?.(new AbortController().signal);
      expect((await readdir(file("elsewhere"))).sort()).toEqual(names);
    });

    it.skipIf(process.platform !== "darwin")(
      "does not write to a cache directory whose ACL lets another user write",
      async () => {
        const { input, publish } = await open();
        await compile(input.configRoot);
        expect(publish).toBeTypeOf("function");
        await promisify(execFile)("/bin/chmod", [
          "+a",
          "group:everyone allow add_file,delete_child",
          cacheRoot,
        ]);
        await publish?.(new AbortController().signal);
        expect(await readdir(cacheRoot)).toEqual([]);
      },
    );

    it("stops keeping classes once startup is cancelled", async () => {
      const { input, publish } = await open();
      await compile(input.configRoot);
      expect(publish).toBeTypeOf("function");
      const controller = new AbortController();
      const publishing = publish?.(controller.signal);
      controller.abort();
      await publishing;
      expect(await readdir(cacheRoot)).toEqual([]);
    });

    it("leaves an unusable cache location to a normal compile", async () => {
      await write(cacheRoot, "a file");
      const { input, publish } = await open();
      expect(publish).toBeUndefined();
      expect(await restored(input.configRoot)).toBeUndefined();
    });

    it("keeps the eight most recently used entries", async () => {
      await publishFirst();
      const used = await onlyEntry();
      for (let index = 0; index < 8; index += 1) {
        const path = join(cacheRoot, `old-${String(index)}`);
        await writeFile(path, "old");
        await utimes(path, index + 1, index + 1);
      }
      await write(file("jdk/release"), "JAVA_VERSION=26");
      await publishFirst();
      const names = await readdir(cacheRoot);
      expect(names).toHaveLength(8);
      expect(names).toContain(used.slice(cacheRoot.length + 1));
      expect(names).not.toContain("old-0");
      expect(names).not.toContain("old-1");
    });
  },
);
