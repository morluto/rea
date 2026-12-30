import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../../src/config/parseConfig.js";
import {
  applyUserConfigurationDefaults,
  parseUserConfig,
} from "../../src/config/userConfig.js";
import { userConfigFilePath } from "../../src/application/UserConfigurationLocation.js";
import {
  loadUserConfiguration,
  loadUserConfigurationDefaults,
  updateUserConfig,
} from "../../src/application/UserConfigurationStore.js";

const collision = vi.hoisted(() => ({
  create: undefined as ((backup: string) => Promise<void>) | undefined,
  swap: undefined as ((backup: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      const [source, destination] = args;
      if (
        collision.create !== undefined &&
        typeof destination === "string" &&
        destination.endsWith(".rea.backup")
      ) {
        const create = collision.create;
        collision.create = undefined;
        await create(destination);
      }
      return actual.link(source, destination);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const [path] = args;
      if (
        collision.swap !== undefined &&
        typeof path === "string" &&
        path.endsWith(".rea.backup")
      ) {
        const swap = collision.swap;
        collision.swap = undefined;
        await swap(path);
      }
      return actual.lstat(path);
    },
  };
});

const roots: string[] = [];

afterEach(async () => {
  collision.create = undefined;
  collision.swap = undefined;
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("userConfigFilePath", () => {
  it("prefers XDG_CONFIG_HOME when set to an absolute path", () => {
    const path = userConfigFilePath(
      { XDG_CONFIG_HOME: "/custom/xdg" },
      "darwin",
    );
    expect(path).toBe("/custom/xdg/rea/rea.json");
  });

  it("falls back to ~/.config when XDG_CONFIG_HOME is relative or empty", () => {
    const home = "/home/custom";
    expect(
      userConfigFilePath({ HOME: home, XDG_CONFIG_HOME: "relative" }, "linux"),
    ).toBe(posix.join(home, ".config", "rea", "rea.json"));
    expect(
      userConfigFilePath({ HOME: home, XDG_CONFIG_HOME: "" }, "linux"),
    ).toBe(posix.join(home, ".config", "rea", "rea.json"));
  });

  it("resolves under USERPROFILE on Windows", () => {
    const home = "C:\\Users\\custom";
    expect(userConfigFilePath({ USERPROFILE: home }, "win32")).toBe(
      win32.join(home, ".config", "rea", "rea.json"),
    );
  });
});

describe("parseUserConfig", () => {
  it("accepts known provider settings with string values", () => {
    const parsed = parseUserConfig({
      GHIDRA_INSTALL_DIR: "/opt/ghidra",
      JAVA_HOME: "/usr/lib/jvm",
    });
    expect(parsed).toEqual({
      ok: true,
      value: { GHIDRA_INSTALL_DIR: "/opt/ghidra", JAVA_HOME: "/usr/lib/jvm" },
    });
  });

  it("rejects unknown keys so a typo'd edit fails loudly", () => {
    const parsed = parseUserConfig({ GHIDRA_INSTALLL_DIR: "/opt/ghidra" });
    expect(parsed.ok).toBe(false);
  });

  it("accepts REA_WABT_BIN_DIRECTORY like the other host-stable tool paths", () => {
    expect(
      parseUserConfig({ REA_WABT_BIN_DIRECTORY: "/opt/homebrew/opt/wabt/bin" }),
    ).toEqual({
      ok: true,
      value: { REA_WABT_BIN_DIRECTORY: "/opt/homebrew/opt/wabt/bin" },
    });
  });

  it("refuses to save a relative REA_WABT_BIN_DIRECTORY that the WASM lane leaves to its own admission", () => {
    expect(parseUserConfig({ REA_WABT_BIN_DIRECTORY: "wabt/bin" })).toEqual({
      ok: false,
      error: expect.objectContaining({
        settings: [
          {
            setting: "REA_WABT_BIN_DIRECTORY",
            constraint: "must be absolute",
          },
        ],
      }),
    });
    expect(parseConfig({ REA_WABT_BIN_DIRECTORY: "wabt/bin" }).ok).toBe(true);
  });

  it("refuses to save a relative REA_KUNA_COMMAND that the Kuna lane leaves to its own admission", () => {
    expect(parseUserConfig({ REA_KUNA_COMMAND: "bin/kuna" })).toEqual({
      ok: false,
      error: expect.objectContaining({
        settings: [
          { setting: "REA_KUNA_COMMAND", constraint: "must be absolute" },
        ],
      }),
    });
    expect(parseConfig({ REA_KUNA_COMMAND: "bin/kuna" }).ok).toBe(true);
  });

  it("rejects non-string values", () => {
    const parsed = parseUserConfig({ GHIDRA_INSTALL_DIR: 42 });
    expect(parsed.ok).toBe(false);
  });

  it("rejects empty-string values so a saved empty setting cannot block startup", () => {
    const parsed = parseUserConfig({ GHIDRA_INSTALL_DIR: "" });
    expect(parsed.ok).toBe(false);
  });

  it("rejects non-object documents", () => {
    expect(parseUserConfig(["not", "an object"]).ok).toBe(false);
    expect(parseUserConfig(null).ok).toBe(false);
    expect(parseUserConfig("string").ok).toBe(false);
  });
});

describe("applyUserConfigurationDefaults", () => {
  it("keeps explicit values and records only the defaults that filled a gap", () => {
    const environment = { HOME: "/home/user", JAVA_HOME: "/from-env" };
    const merged = applyUserConfigurationDefaults(environment, {
      GHIDRA_INSTALL_DIR: "/from-config",
      JAVA_HOME: "/from-config",
    });
    expect(merged.environment).toEqual({
      ...environment,
      GHIDRA_INSTALL_DIR: "/from-config",
    });
    expect([...merged.savedDefaults]).toEqual(["GHIDRA_INSTALL_DIR"]);
    expect(Object.isFrozen(merged.environment)).toBe(true);
  });
});

describe("Unicode in REA user settings", () => {
  const signature = Buffer.from([0xef, 0xbb, 0xbf]);
  const writeConfig = async (bytes: Buffer) => {
    const xdg = tempHome();
    const environment = { XDG_CONFIG_HOME: xdg };
    const path = userConfigFilePath(environment, process.platform);
    await mkdir(join(xdg, "rea"));
    await writeFile(path, bytes);
    return { environment, path };
  };

  it("rejects a provider path with a lone surrogate escaped in valid JSON", async () => {
    const raw = Buffer.from(
      JSON.stringify({ JAVA_HOME: join(tempHome(), "jdk\uD800") }),
    );
    const { environment, path } = await writeConfig(raw);
    expect(await loadUserConfigurationDefaults(environment)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("JAVA_HOME") },
    });
    expect((await readFile(path)).equals(raw)).toBe(true);
  });

  it("rejects a malformed provider path before replacing a valid Unicode setting", async () => {
    const command = join(tempHome(), "kuna-😀");
    const raw = Buffer.from(JSON.stringify({ REA_KUNA_COMMAND: command }));
    const { environment, path } = await writeConfig(raw);
    expect(await loadUserConfigurationDefaults(environment)).toEqual({
      ok: true,
      value: { REA_KUNA_COMMAND: command },
    });
    await expect(
      updateUserConfig(
        environment,
        { REA_KUNA_COMMAND: command + "\uDC00" },
        [],
      ),
    ).rejects.toMatchObject({
      settings: [
        {
          setting: "REA_KUNA_COMMAND",
          constraint: expect.stringContaining("Unicode"),
        },
      ],
    });
    expect((await readFile(path)).equals(raw)).toBe(true);
    await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each([
    ["without a signature", Buffer.alloc(0)],
    ["with one signature", signature],
  ] as const)(
    "loads a file %s, preserving U+FEFF inside the value",
    async (_, prefix) => {
      const saved = join(tempHome(), "jdk\uFEFF25");
      const original = Buffer.concat([
        prefix,
        Buffer.from(JSON.stringify({ JAVA_HOME: saved }) + "\r\n"),
      ]);
      const { environment, path } = await writeConfig(original);
      expect(await loadUserConfigurationDefaults(environment)).toEqual({
        ok: true,
        value: { JAVA_HOME: saved },
      });
      expect(
        await updateUserConfig(environment, { JAVA_HOME: saved }, []),
      ).toEqual({
        settings: { JAVA_HOME: saved },
        removed: [],
      });
      expect((await readFile(path)).equals(original)).toBe(true);
      await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it.each(["set", "unset"] as const)(
    "preserves the original bytes and writes JSON without a BOM on %s",
    async (edit) => {
      const saved = join(tempHome(), "old-jdk");
      const replacement = join(tempHome(), "new-jdk");
      const original = Buffer.concat([
        signature,
        Buffer.from(JSON.stringify({ JAVA_HOME: saved }, null, 2) + "\r\n"),
      ]);
      const { environment, path } = await writeConfig(original);
      const expected = edit === "set" ? { JAVA_HOME: replacement } : {};
      const result = await updateUserConfig(
        environment,
        expected,
        edit === "set" ? [] : ["JAVA_HOME"],
      );
      expect(result).toMatchObject({ settings: expected });
      expect((await readFile(`${path}.rea.backup`)).equals(original)).toBe(
        true,
      );
      expect(await readFile(path, "utf8")).toBe(
        JSON.stringify(expected, null, 2) + "\n",
      );
    },
  );

  it.each([
    [
      "two signatures",
      Buffer.concat([signature, signature, Buffer.from("{}")]),
      "valid JSON",
    ],
    ["a signature after whitespace", Buffer.from(" \uFEFF{}"), "valid JSON"],
    ["an empty document", Buffer.alloc(0), "valid JSON"],
    ["a signature with no JSON value", signature, "valid JSON"],
    [
      "invalid encoding after the signature",
      Buffer.concat([signature, Buffer.from([0xff])]),
      "valid UTF-8",
    ],
  ] as const)("rejects %s", async (_, bytes, reason) => {
    const { environment, path } = await writeConfig(bytes);
    const result = await loadUserConfigurationDefaults(environment);
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(reason) },
    });
    expect((await readFile(path)).equals(bytes)).toBe(true);
  });
});

describe("loadUserConfigurationDefaults", () => {
  it("loads validated defaults from the selected config file", async () => {
    const root = tempHome();
    const path = userConfigFilePath({ HOME: root }, "darwin");
    await mkdir(join(root, ".config", "rea"), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({ GHIDRA_INSTALL_DIR: "/opt/ghidra" }),
    );
    expect(
      await loadUserConfigurationDefaults({ HOME: root }, "darwin"),
    ).toEqual({
      ok: true,
      value: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
    });
  });

  it("loads no defaults when the file is missing", async () => {
    expect(
      await loadUserConfigurationDefaults({ HOME: tempHome() }, "darwin"),
    ).toEqual({
      ok: true,
      value: {},
    });
  });

  it.skipIf(process.platform === "win32")(
    "follows a regular config symlink for startup and refuses to edit the link",
    async () => {
      const root = tempHome();
      const path = userConfigFilePath({ HOME: root }, "darwin");
      const target = join(root, "selected.json");
      const text = '{ "JAVA_HOME": "/linked" }\n';
      await mkdir(join(root, ".config", "rea"), { recursive: true });
      await writeFile(target, text);
      await symlink(target, path);
      expect(
        await loadUserConfigurationDefaults({ HOME: root }, "darwin"),
      ).toEqual({
        ok: true,
        value: { JAVA_HOME: "/linked" },
      });
      await expect(
        updateUserConfig({ HOME: root }, { JAVA_HOME: "/other" }, [], "darwin"),
      ).rejects.toThrow("regular JSON file");
      expect(await readFile(target, "utf8")).toBe(text);
      expect(await readdir(join(root, ".config", "rea"))).toEqual(["rea.json"]);
    },
  );
});

it.skipIf(process.platform === "win32")(
  "edits and backs up the config selected through native symlink and parent traversal",
  async () => {
    const home = tempHome();
    const lexical = join(home, "lexical");
    const physical = join(home, "physical");
    await mkdir(join(lexical, "rea"), { recursive: true });
    await mkdir(join(physical, "child"), { recursive: true });
    await mkdir(join(physical, "rea"), { recursive: true });
    await symlink(join(physical, "child"), join(lexical, "alias"));
    const selectedConfigHome = `${lexical}/alias/..`;
    const selected = join(physical, "rea", "rea.json");
    const decoy = join(lexical, "rea", "rea.json");
    const selectedBytes = '{ "JAVA_HOME": "/selected-java" }\n';
    const decoyBytes = '{ "JAVA_HOME": "/decoy-java" }\n';
    await writeFile(selected, selectedBytes);
    await writeFile(decoy, decoyBytes);

    const environment = { HOME: home, XDG_CONFIG_HOME: selectedConfigHome };
    expect(await loadUserConfigurationDefaults(environment)).toEqual({
      ok: true,
      value: { JAVA_HOME: "/selected-java" },
    });
    await updateUserConfig(environment, { JAVA_HOME: "/updated-java" }, []);
    expect(JSON.parse(await readFile(selected, "utf8"))).toEqual({
      JAVA_HOME: "/updated-java",
    });
    expect(await readFile(`${selected}.rea.backup`, "utf8")).toBe(
      selectedBytes,
    );
    expect(await readFile(decoy, "utf8")).toBe(decoyBytes);
    expect(await readdir(join(lexical, "rea"))).toEqual(["rea.json"]);
    expect((await readdir(join(physical, "rea"))).sort()).toEqual([
      "rea.json",
      "rea.json.rea.backup",
    ]);
  },
);

it
  .skipIf(process.platform === "win32")
  .for(["default", "native-parent"] as const)(
  "creates the first saved config through a parent directory alias (%s)",
  async (layout) => {
    const home = tempHome();
    const physical = join(home, "physical");
    const lexical = join(home, "lexical");
    const nested = layout === "native-parent";
    const link = nested ? join(lexical, "alias") : join(home, ".config");
    const target = nested ? join(physical, "child") : physical;
    await mkdir(target, { recursive: true });
    await mkdir(lexical);
    await symlink(target, link);
    const environment: NodeJS.ProcessEnv = nested
      ? { HOME: home, XDG_CONFIG_HOME: `${link}/..` }
      : { HOME: home };
    const settings = { JAVA_HOME: "/initial-java" };
    const selectedDirectory = join(physical, "rea");

    await expect(
      readFile(join(selectedDirectory, "rea.json")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await updateUserConfig(environment, settings, [])).toEqual({
      settings,
      removed: [],
    });
    expect(
      JSON.parse(await readFile(join(selectedDirectory, "rea.json"), "utf8")),
    ).toEqual(settings);
    expect(await readdir(selectedDirectory)).toEqual(["rea.json"]);
    expect(await readdir(lexical)).toEqual(nested ? ["alias"] : []);
  },
);

it.each([
  { edit: "set", key: "JAVA_HOME", previousBackup: true },
  { edit: "unset", key: "JAVA_\\u0048OME", previousBackup: false },
])(
  "protects duplicate rea.json declarations before an unrelated $edit",
  async ({ edit, key, previousBackup }) => {
    const root = tempHome();
    const environment = { XDG_CONFIG_HOME: root };
    const directory = join(root, "rea");
    const path = join(directory, "rea.json");
    const backup = path + ".rea.backup";
    const first = join(root, "manual-jdk");
    const second = join(root, "effective-jdk");
    const existing = join(root, "previous-ghidra");
    const source = Buffer.from(
      `\uFEFF{"JAVA_HOME":${JSON.stringify(first)},"${key}":${JSON.stringify(second)},"GHIDRA_INSTALL_DIR":${JSON.stringify(existing)}}\r\n`,
    );
    await mkdir(directory);
    await writeFile(path, source);
    if (previousBackup) await writeFile(backup, "{}\n");
    const settings = { JAVA_HOME: second, GHIDRA_INSTALL_DIR: existing };
    expect(await loadUserConfigurationDefaults(environment)).toEqual({
      ok: true,
      value: settings,
    });
    expect(
      await updateUserConfig(environment, { JAVA_HOME: second }, []),
    ).toEqual({ settings, removed: [] });

    const change = () =>
      edit === "set"
        ? updateUserConfig(
            environment,
            { GHIDRA_INSTALL_DIR: join(root, "new-ghidra") },
            [],
          )
        : updateUserConfig(environment, {}, ["GHIDRA_INSTALL_DIR"]);
    await expect(change()).rejects.toThrow(/duplicate.*JAVA_HOME/iu);
    expect((await readFile(path)).equals(source)).toBe(true);
    expect((await readdir(directory)).sort()).toEqual(
      previousBackup ? ["rea.json", "rea.json.rea.backup"] : ["rea.json"],
    );
    if (previousBackup) expect(await readFile(backup, "utf8")).toBe("{}\n");

    await writeFile(path, JSON.stringify(settings));
    const result = await change();
    expect(result.settings.JAVA_HOME).toBe(second);
    expect(result.settings.GHIDRA_INSTALL_DIR).toBe(
      edit === "set" ? join(root, "new-ghidra") : undefined,
    );
  },
);

describe("updateUserConfig", () => {
  it("creates the config file with sorted settings and a trailing newline", async () => {
    const root = tempHome();
    const saved = await updateUserConfig(
      { HOME: root },
      { JAVA_HOME: "/usr/lib/jvm", GHIDRA_INSTALL_DIR: "/opt/ghidra" },
      [],
      "darwin",
    );
    expect(saved.settings).toEqual({
      GHIDRA_INSTALL_DIR: "/opt/ghidra",
      JAVA_HOME: "/usr/lib/jvm",
    });
    const onDisk = await readFile(
      join(root, ".config", "rea", "rea.json"),
      "utf8",
    );
    expect(onDisk).toBe(
      '{\n  "GHIDRA_INSTALL_DIR": "/opt/ghidra",\n  "JAVA_HOME": "/usr/lib/jvm"\n}\n',
    );
  });

  it("merges into an existing config without dropping other keys", async () => {
    const root = tempHome();
    await updateUserConfig(
      { HOME: root },
      { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
      [],
      "darwin",
    );
    const saved = await updateUserConfig(
      { HOME: root },
      { JAVA_HOME: "/usr/lib/jvm" },
      [],
      "darwin",
    );
    expect(saved.settings).toEqual({
      GHIDRA_INSTALL_DIR: "/opt/ghidra",
      JAVA_HOME: "/usr/lib/jvm",
    });
  });

  it("unset removes only the named keys and reports what was removed", async () => {
    const root = tempHome();
    await updateUserConfig(
      { HOME: root },
      { GHIDRA_INSTALL_DIR: "/opt/ghidra", JAVA_HOME: "/usr/lib/jvm" },
      [],
      "darwin",
    );
    const { removed } = await updateUserConfig(
      { HOME: root },
      {},
      ["GHIDRA_INSTALL_DIR"],
      "darwin",
    );
    expect(removed).toEqual(["GHIDRA_INSTALL_DIR"]);
    const onDisk = JSON.parse(
      await readFile(join(root, ".config", "rea", "rea.json"), "utf8"),
    );
    expect(onDisk).toEqual({ JAVA_HOME: "/usr/lib/jvm" });
  });

  it("unset on a missing file is a no-op", async () => {
    const { removed } = await updateUserConfig(
      { HOME: tempHome() },
      {},
      ["JAVA_HOME"],
      "darwin",
    );
    expect(removed).toEqual([]);
  });

  it("keeps the exact first snapshot and leaves no lock or staging entries", async () => {
    const root = tempHome();
    const path = userConfigFilePath({ HOME: root }, "darwin");
    const configDir = join(root, ".config", "rea");
    const original = Buffer.from(
      '{ \t"GHIDRA_INSTALL_DIR": "/opt/ghidra" }\r\n',
    );
    await mkdir(configDir, { recursive: true });
    await writeFile(path, original);
    await updateUserConfig(
      { HOME: root },
      {},
      ["GHIDRA_INSTALL_DIR"],
      "darwin",
    );
    await updateUserConfig(
      { HOME: root },
      { JAVA_HOME: "/other" },
      [],
      "darwin",
    );
    expect((await readdir(configDir)).sort()).toEqual([
      "rea.json",
      "rea.json.rea.backup",
    ]);
    expect((await readFile(`${path}.rea.backup`)).equals(original)).toBe(true);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      JAVA_HOME: "/other",
    });
  });
  it
    .skipIf(process.platform === "win32")
    .for(["directory", "symlink", "fifo", "hardlink"] as const)(
    "refuses an edit when the backup path is a %s",
    async (kind) => {
      const root = tempHome();
      const path = userConfigFilePath({ HOME: root }, "darwin");
      const configDir = join(root, ".config", "rea");
      const backup = `${path}.rea.backup`;
      const target = join(root, "target");
      const original = '{ "JAVA_HOME": "/original" }\n';
      await mkdir(configDir, { recursive: true });
      await writeFile(path, original);
      await writeFile(target, "target bytes\n");
      await chmod(target, 0o640);
      if (kind === "directory") await mkdir(backup);
      else if (kind === "symlink") await symlink(target, backup);
      else if (kind === "hardlink") await link(target, backup);
      else execFileSync("mkfifo", [backup]);

      await expect(
        updateUserConfig({ HOME: root }, { JAVA_HOME: "/new" }, [], "darwin"),
      ).rejects.toThrow(
        kind === "hardlink"
          ? "The backup has multiple hard links"
          : "The backup is not a regular file",
      );
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await readFile(target, "utf8")).toBe("target bytes\n");
      expect((await stat(target)).mode & 0o777).toBe(0o640);
      expect((await readdir(configDir)).sort()).toEqual([
        "rea.json",
        "rea.json.rea.backup",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a regular first backup and restricts its mode",
    async () => {
      const root = tempHome();
      const path = userConfigFilePath({ HOME: root }, "darwin");
      const backup = `${path}.rea.backup`;
      const snapshot = '{ "JAVA_HOME": "/first" }\n';
      await mkdir(join(root, ".config", "rea"), { recursive: true });
      await writeFile(path, '{ "JAVA_HOME": "/current" }\n');
      await writeFile(backup, snapshot);
      await chmod(backup, 0o640);

      await updateUserConfig(
        { HOME: root },
        { JAVA_HOME: "/new" },
        [],
        "darwin",
      );
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        JAVA_HOME: "/new",
      });
      expect(await readFile(backup, "utf8")).toBe(snapshot);
      expect((await stat(backup)).mode & 0o777).toBe(0o600);
    },
  );

  it.for(["regular", "directory"] as const)(
    "validates a %s backup that appears during the no-replace write",
    async (kind) => {
      const root = tempHome();
      const path = userConfigFilePath({ HOME: root }, "darwin");
      const backup = `${path}.rea.backup`;
      const original = '{ "JAVA_HOME": "/original" }\n';
      const snapshot = '{ "JAVA_HOME": "/collision" }\n';
      await mkdir(join(root, ".config", "rea"), { recursive: true });
      await writeFile(path, original);
      collision.create = async (destination) => {
        if (kind === "directory") await mkdir(destination);
        else {
          await writeFile(destination, snapshot);
          await chmod(destination, 0o640);
        }
      };

      const edit = updateUserConfig(
        { HOME: root },
        { JAVA_HOME: "/new" },
        [],
        "darwin",
      );
      if (kind === "directory") {
        await expect(edit).rejects.toThrow("The backup is not a regular file");
        expect(await readFile(path, "utf8")).toBe(original);
      } else {
        await edit;
        expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
          JAVA_HOME: "/new",
        });
        expect(await readFile(backup, "utf8")).toBe(snapshot);
        if (process.platform !== "win32")
          expect((await stat(backup)).mode & 0o777).toBe(0o600);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses an edit when the backup is replaced while it is checked",
    async () => {
      const root = tempHome();
      const path = userConfigFilePath({ HOME: root }, "darwin");
      const backup = `${path}.rea.backup`;
      const original = '{ "JAVA_HOME": "/original" }\n';
      await mkdir(join(root, ".config", "rea"), { recursive: true });
      await writeFile(path, original);
      await writeFile(backup, '{ "JAVA_HOME": "/first" }\n');
      collision.swap = async (destination) => {
        await rm(destination);
        await writeFile(destination, '{ "JAVA_HOME": "/replacement" }\n');
      };

      await expect(
        updateUserConfig({ HOME: root }, { JAVA_HOME: "/new" }, [], "darwin"),
      ).rejects.toThrow("The backup changed while it was being checked");
      expect(await readFile(path, "utf8")).toBe(original);
    },
  );

  it("rejects a native-invalid value and a second writer without changing the current file", async () => {
    const root = tempHome();
    const environment = { HOME: root };
    const path = userConfigFilePath(environment, "darwin");
    await updateUserConfig(
      environment,
      { JAVA_HOME: "/original" },
      [],
      "darwin",
    );
    const original = await readFile(path, "utf8");
    await expect(
      updateUserConfig(environment, { JAVA_HOME: "relative" }, [], "darwin"),
    ).rejects.toMatchObject({ _tag: "ConfigurationError" });
    await mkdir(`${path}.lock`);
    await expect(
      updateUserConfig(environment, { JAVA_HOME: "/other" }, [], "darwin"),
    ).rejects.toMatchObject({ _tag: "ConfigurationError" });
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(readFile(`${path}.rea.backup`, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("loadUserConfiguration", () => {
  it("reports an unreadable config file as a configuration error, not a crash", async () => {
    const root = tempHome();
    await mkdir(join(root, ".config", "rea", "rea.json"), { recursive: true });
    const result = await loadUserConfiguration({ HOME: root });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("rea.json");
      expect(result.error.message).toContain("could not be read");
    }
  });
});

function tempHome(): string {
  const path = mkdtempSync(join(tmpdir(), "rea-user-config-"));
  roots.push(path);
  return path;
}

it("requires an absolute Zword command in persistent settings", () => {
  const settings = { REA_ZWORD_COMMAND: process.execPath };
  expect(parseUserConfig(settings)).toEqual({ ok: true, value: settings });
  expect(parseUserConfig({ REA_ZWORD_COMMAND: "bin/zword" }).ok).toBe(false);
});
