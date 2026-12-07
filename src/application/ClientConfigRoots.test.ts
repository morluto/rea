import { expect, it } from "vitest";

import {
  absoluteXdgConfigHome,
  mcporterExpandHome,
  mcporterXdgConfigHome,
  vscodeUserDirectory,
  xdgConfigHomeOrDefault,
} from "./ClientConfigRoots.js";

const home = "/home/user";

it.each([
  [undefined, "/home/user/.config", "/home/user/.config"],
  ["", "/home/user/.config", "/home/user/.config"],
  ["relative", "relative", "/home/user/.config"],
  ["/custom", "/custom", "/custom"],
])(
  "reads XDG_CONFIG_HOME=%j as xdg-basedir %s and the XDG rule %s",
  (value, basedir, specification) => {
    const env = value === undefined ? {} : { XDG_CONFIG_HOME: value };
    expect(xdgConfigHomeOrDefault({ home, env })).toBe(basedir);
    expect(absoluteXdgConfigHome({ home, env })).toBe(specification);
  },
);

it.each([
  [undefined, undefined],
  ["", undefined],
  ["relative", undefined],
  [" ~/xdg ", "/home/user/xdg"],
  ["~", "/home/user"],
  [" /custom ", "/custom"],
])("reads XDG_CONFIG_HOME=%j as MCPorter's folder %j", (value, expected) => {
  const env = value === undefined ? {} : { XDG_CONFIG_HOME: value };
  expect(mcporterXdgConfigHome({ home, platform: "linux", env })).toBe(
    expected,
  );
});

it("expands MCPorter home paths and VS Code POSIX user directories using the target platform", () => {
  expect(mcporterExpandHome("~/sub/dir", "C:\\Users\\user", "win32")).toBe(
    "C:\\Users\\user\\sub\\dir",
  );
  expect(mcporterExpandHome("~/sub/dir", "/home/user", "linux")).toBe(
    "/home/user/sub/dir",
  );
  expect(
    mcporterXdgConfigHome({
      home: "C:\\Users\\user",
      platform: "win32",
      env: { XDG_CONFIG_HOME: " ~/xdg " },
    }),
  ).toBe("C:\\Users\\user\\xdg");
  expect(
    vscodeUserDirectory({
      home,
      platform: "linux",
      env: { VSCODE_APPDATA: "/vscode-data" },
    }),
  ).toBe("/vscode-data/Code/User");
  expect(
    vscodeUserDirectory({
      home,
      platform: "darwin",
      env: { VSCODE_PORTABLE: "/portable" },
    }),
  ).toBe("/portable/user-data/User");
  expect(vscodeUserDirectory({ home, platform: "linux", env: {} })).toBe(
    "/home/user/.config/Code/User",
  );
});

it.each(["linux", "darwin"] as const)(
  "resolves relative VS Code data against a qualified %s cwd",
  (platform) => {
    expect(
      vscodeUserDirectory({
        home: "/home/user",
        platform,
        env: { VSCODE_APPDATA: "data", VSCODE_CWD: "/work" },
      }),
    ).toBe("/work/data/Code/User");
  },
);

it("keeps qualified Windows VS Code roots independent of the host", () => {
  expect(
    vscodeUserDirectory({
      home: "C:\\Users\\user",
      platform: "win32",
      env: { VSCODE_APPDATA: "D:\\data" },
    }),
  ).toBe("D:\\data\\Code\\User");
  expect(
    vscodeUserDirectory({
      home: "C:\\Users\\user",
      platform: "win32",
      env: { VSCODE_APPDATA: "data", VSCODE_CWD: "D:\\work" },
    }),
  ).toBe("D:\\work\\data\\Code\\User");
  expect(
    vscodeUserDirectory({
      home: "C:\\Users\\user",
      platform: "win32",
      env: { VSCODE_PORTABLE: "\\\\server\\share\\portable" },
    }),
  ).toBe("\\\\server\\share\\portable\\user-data\\User");
});
