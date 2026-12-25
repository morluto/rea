import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  nixRegistrationLauncher,
  removedReaInstallation,
} from "../../../src/application/InstalledReaPackage.js";

const fixture = vi.hoisted(() => ({
  files: new Map<string, string>(),
  links: new Map<string, string>(),
  scripts: new Map<string, string>(),
  reads: new Set<string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    accessSync: (...args: Parameters<typeof original.accessSync>) => {
      const path = String(args[0]);
      if (!fixture.files.has(path) && !fixture.links.has(path))
        original.accessSync(...args);
    },
    readFileSync: (...args: Parameters<typeof original.readFileSync>) =>
      fixture.files.get(String(args[0])) ?? original.readFileSync(...args),
    readlinkSync: (...args: Parameters<typeof original.readlinkSync>) => {
      fixture.reads.add(String(args[0]));
      return (
        fixture.links.get(String(args[0])) ?? original.readlinkSync(...args)
      );
    },
    realpathSync: Object.assign(
      (...args: Parameters<typeof original.realpathSync>) =>
        fixture.links.get(String(args[0])) ?? original.realpathSync(...args),
      {
        native: (...args: Parameters<typeof original.realpathSync.native>) =>
          fixture.scripts.get(String(args[0])) ??
          fixture.links.get(String(args[0])) ??
          original.realpathSync.native(...args),
      },
    ),
    statSync: (...args: Parameters<typeof original.statSync>) => {
      const content = fixture.files.get(String(args[0]));
      return content === undefined
        ? original.statSync(...args)
        : ({
            isFile: () => true,
            size: Buffer.byteLength(content),
          } as unknown as ReturnType<typeof original.statSync>);
    },
  };
});

const store = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz";
const node = store + "-rea-nodejs-24.24.0/bin/node";
const app = store + "-rea-agents-7.1.0/bin/rea";
const prerelease = store + "-rea-agents-7.2.0-rc.1/bin/rea";

it.each([app, app + "-agents", prerelease, prerelease + "-agents"])(
  "recognizes a collected REA launcher %s",
  (script) => {
    expect(removedReaInstallation(node, script, "linux")).toBe("nix");
  },
);
it.each([
  ["/usr/bin/node", app],
  [node.replace("rea-nodejs", "nodejs"), app],
  [node, app.replace("rea-agents", "other")],
  [node, app.replace("7.1.0", "7")],
  [node, app.replace("7.1.0", "7.1.0-01")],
  [node, app.replace("abc", "abc\\")],
  [node, app.replace("123", "1234")],
  [node, app.replace("abc", "abe")],
  [node, app.replace("bin/rea", "bin/other")],
  [node, app.replace("bin/rea", "lib/../bin/rea")],
  [node, "/elsewhere" + app],
] as const)("leaves lookalike launcher %# unclaimed", (runtime, script) => {
  expect(removedReaInstallation(runtime, script, "linux")).toBeUndefined();
});
it("keeps the store convention specific to Linux", () => {
  expect(removedReaInstallation(node, app, "darwin")).toBeUndefined();
});
it.each(["7.1.0", "7.2.0-rc.1"])(
  "recognizes a Home Manager profile launcher for %s",
  (version) => {
    const packageRoot = store + "-rea-agents-" + version;
    const script = packageRoot + "/lib/node_modules/rea-agents/scripts/rea.mjs";
    const launcher = "/home/tester/.nix-profile/bin/rea";
    fixture.links.set(
      "/home/tester/.nix-profile",
      store + "-home-manager-path",
    );
    fixture.links.set(launcher, script);
    fixture.links.set(packageRoot + "/bin/rea", script);
    fixture.files.set(
      packageRoot + "/lib/node_modules/rea-agents/package.json",
      JSON.stringify({ name: "rea-agents", bin: { rea: "scripts/rea.mjs" } }),
    );
    fixture.files.set(script, `#!${node}\n`);
    expect(nixRegistrationLauncher(launcher, node, "linux")).toEqual({
      kind: "profile",
      path: launcher,
    });
  },
);

it("follows a symlinked launcher to the Nix profile it selects", () => {
  const version = "7.1.0";
  const packageRoot = store + "-rea-agents-" + version;
  const script = packageRoot + "/lib/node_modules/rea-agents/scripts/rea.mjs";
  const profileLauncher = "/home/tester/.nix-profile/bin/rea";
  const alias = "/home/tester/.local/bin/rea";
  fixture.links.set("/home/tester/.nix-profile", store + "-home-manager-path");
  fixture.links.set(profileLauncher, script);
  fixture.links.set(dirname(alias), dirname(alias));
  fixture.links.set(alias, profileLauncher);
  fixture.scripts.set(alias, script);
  fixture.links.set(packageRoot + "/bin/rea", script);
  fixture.files.set(
    packageRoot + "/lib/node_modules/rea-agents/package.json",
    JSON.stringify({ name: "rea-agents", bin: { rea: "scripts/rea.mjs" } }),
  );
  fixture.files.set(script, `#!${node}\n`);
  expect(nixRegistrationLauncher(alias, node, "linux")).toEqual({
    kind: "profile",
    path: profileLauncher,
  });
});

it("follows a relative launcher link from its real directory", () => {
  const packageRoot = store + "-rea-agents-7.1.0";
  const script = packageRoot + "/lib/node_modules/rea-agents/scripts/rea.mjs";
  const home = "/profiles/relative";
  const profileLauncher = join(home, ".nix-profile/bin/rea");
  const alias = join(home, ".local/bin/rea");
  const physicalBin = join(home, "dotfiles/tools/bin");
  fixture.links.set(join(home, ".nix-profile"), store + "-home-manager-path");
  fixture.links.set(profileLauncher, script);
  fixture.links.set(dirname(alias), physicalBin);
  fixture.links.set(join(physicalBin, "rea"), "../../../.nix-profile/bin/rea");
  fixture.scripts.set(alias, script);
  fixture.links.set(packageRoot + "/bin/rea", script);
  fixture.files.set(
    packageRoot + "/lib/node_modules/rea-agents/package.json",
    JSON.stringify({ name: "rea-agents", bin: { rea: "scripts/rea.mjs" } }),
  );
  fixture.files.set(script, `#!${node}\n`);
  expect(nixRegistrationLauncher(alias, node, "linux")).toEqual({
    kind: "profile",
    path: profileLauncher,
  });
});

it.each(["rea", "rea-agents"])(
  "follows a directory link to the selected profile's %s",
  (bin) => {
    const root = "/profiles/example";
    const location = root + "/selected profile";
    const packageRoot = store + "-rea-agents-7.2.0";
    const script = packageRoot + "/lib/node_modules/rea-agents/scripts/rea.mjs";
    const launcher = location + "/bin/" + bin;
    const alias = root + "/tools/bin/" + bin;
    fixture.links.set(root, root);
    fixture.links.set(root + "/tools", root + "/toolchain");
    fixture.links.set(root + "/toolchain/bin", "../active");
    fixture.links.set(root + "/active", location + "/bin");
    fixture.links.set(location, store + "-profile");
    for (const path of [
      launcher,
      alias,
      root + "/active/" + bin,
      packageRoot + "/bin/" + bin,
    ])
      fixture.links.set(path, script);
    fixture.files.set(
      packageRoot + "/lib/node_modules/rea-agents/package.json",
      JSON.stringify({ name: "rea-agents", bin: { rea: "scripts/rea.mjs" } }),
    );
    fixture.files.set(script, `#!${node}\n`);
    expect(nixRegistrationLauncher(alias, node, "linux")).toEqual({
      kind: "profile",
      path: launcher,
    });
    expect(nixRegistrationLauncher(alias, node, "darwin")).toBeUndefined();
    expect(
      nixRegistrationLauncher(
        alias,
        node.replace("24.24.0", "24.25.0"),
        "linux",
      ),
    ).toBeUndefined();
    fixture.links.set(alias, store + "-other/bin/rea");
    expect(nixRegistrationLauncher(alias, node, "linux")).toBeUndefined();
  },
);

it("stops a directory link cycle before reaching an unrelated launcher", () => {
  const root = "/profiles/cycle";
  fixture.links.set(root, root);
  fixture.links.set(root + "/links", root + "/more");
  fixture.links.set(root + "/more", root + "/links");
  const packageRoot = store + "-rea-agents-7.3.0";
  const script = packageRoot + "/lib/node_modules/rea-agents/scripts/rea.mjs";
  fixture.files.set(script, `#!${node}\n`);
  fixture.files.set(
    packageRoot + "/lib/node_modules/rea-agents/package.json",
    JSON.stringify({ name: "rea-agents", bin: { rea: "scripts/rea.mjs" } }),
  );
  for (const dir of ["links", "more"])
    fixture.links.set(root + "/" + dir + "/rea", script);
  expect(
    nixRegistrationLauncher(root + "/links/rea", node, "linux"),
  ).toBeUndefined();
});

it("does not read links for a non-REA command in a Nix runtime", () => {
  const path = "/profiles/other/tool";
  fixture.scripts.set(path, store + "-other/bin/tool");
  fixture.links.set(dirname(path), "/profiles/other");
  fixture.reads.clear();
  expect(nixRegistrationLauncher(path, node, "linux")).toBeUndefined();
  expect([...fixture.reads]).toEqual([]);
});

it("declines a file alias if its target selects a different REA installation", () => {
  const profile = "/profiles/alternate";
  const path = "/profiles/shared/selected";
  const command = profile + "/bin/rea";
  const scripts = ["7.2.1", "7.2.2"].map((version) => {
    const root =
      store + "-rea-agents-" + version + "/lib/node_modules/rea-agents";
    const script = root + "/scripts/rea.mjs";
    fixture.files.set(script, `#!${node}\n`);
    fixture.files.set(
      root + "/package.json",
      JSON.stringify({ name: "rea-agents", bin: { rea: "scripts/rea.mjs" } }),
    );
    return script;
  });
  fixture.links.set(dirname(path), dirname(path));
  fixture.links.set(profile, store + "-profile");
  fixture.links.set(path, command);
  fixture.scripts.set(path, scripts[0]!);
  fixture.scripts.set(command, scripts[1]!);
  expect(nixRegistrationLauncher(path, node, "linux")).toBeUndefined();
});
