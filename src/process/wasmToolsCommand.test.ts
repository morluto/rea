import { expect, it } from "vitest";
import { WASM_TOOLS_VERSION } from "../domain/wasm/wasmArtifact.js";
import {
  selectWasmToolsCommand,
  WASM_TOOLS_RELEASE_URL,
  WASM_TOOLS_WELL_KNOWN_PATHS,
  wasmToolsInstallSteps,
} from "./wasmToolsCommand.js";

const only =
  (...present: string[]) =>
  (path: string) =>
    present.includes(path);

it("selects an absolute REA_WASM_TOOLS_PATH without probing discovery", () => {
  const probed: string[] = [];
  expect(
    selectWasmToolsCommand(
      { REA_WASM_TOOLS_PATH: "/opt/tools/wasm-tools", PATH: "/usr/bin" },
      "darwin",
      (path) => {
        probed.push(path);
        return true;
      },
    ),
  ).toEqual({
    status: "selected",
    path: "/opt/tools/wasm-tools",
    source: "setting",
  });
  expect(probed).toEqual([]);
});

it.each(["wasm-tools", "./bin/wasm-tools", ""])(
  "refuses a relative REA_WASM_TOOLS_PATH %j instead of discovering another copy",
  (configured) => {
    expect(
      selectWasmToolsCommand(
        { REA_WASM_TOOLS_PATH: configured, PATH: "/usr/bin" },
        "darwin",
        () => true,
      ),
    ).toEqual({ status: "invalid-setting", configured });
  },
);

it("prefers the first executable on PATH and skips relative PATH entries", () => {
  expect(
    selectWasmToolsCommand(
      { PATH: "relative:/first:/second" },
      "darwin",
      only(
        "relative/wasm-tools",
        "/second/wasm-tools",
        "/opt/homebrew/bin/wasm-tools",
      ),
    ),
  ).toEqual({ status: "selected", path: "/second/wasm-tools", source: "PATH" });
});

it("falls back to Homebrew locations a desktop-launched PATH omits", () => {
  expect(
    selectWasmToolsCommand(
      { PATH: "/usr/bin:/bin" },
      "darwin",
      only("/opt/homebrew/bin/wasm-tools"),
    ),
  ).toEqual({
    status: "selected",
    path: "/opt/homebrew/bin/wasm-tools",
    source: "well-known",
  });
  expect(
    selectWasmToolsCommand(
      { PATH: "/usr/bin" },
      "linux",
      only("/home/linuxbrew/.linuxbrew/bin/wasm-tools"),
    ),
  ).toMatchObject({ status: "selected", source: "well-known" });
});

it("ignores the retired WABT directory and lists every location it checked", () => {
  expect(
    selectWasmToolsCommand(
      {
        REA_WABT_BIN_DIRECTORY: "/opt/homebrew/opt/wabt/bin",
        PATH: "/usr/bin:/usr/local/bin",
      },
      "darwin",
      only("/opt/homebrew/opt/wabt/bin/wasm-tools"),
    ),
  ).toEqual({
    status: "missing",
    checked: [
      "/usr/bin/wasm-tools",
      "/usr/local/bin/wasm-tools",
      "/opt/homebrew/bin/wasm-tools",
    ],
  });
});

const INSTALL_HOSTS = ["darwin", "linux", "win32", "freebsd"] as const;

it.each([
  { platform: "darwin", homebrew: true, releases: false },
  { platform: "linux", homebrew: false, releases: true },
  { platform: "win32", homebrew: false, releases: true },
  { platform: "freebsd", homebrew: false, releases: false },
] as const)(
  "names install steps and lookup locations that exist on $platform",
  ({ platform, homebrew, releases }) => {
    const steps = wasmToolsInstallSteps(platform);
    expect(steps.includes("brew install wasm-tools")).toBe(homebrew);
    expect(steps.includes(WASM_TOOLS_RELEASE_URL)).toBe(releases);
    expect(steps).toContain(
      `cargo install --locked wasm-tools@${WASM_TOOLS_VERSION}`,
    );
    expect(steps).toContain("rea config --set REA_WASM_TOOLS_PATH=");
    for (const host of INSTALL_HOSTS)
      for (const path of WASM_TOOLS_WELL_KNOWN_PATHS[host] ?? [])
        expect(steps.includes(path)).toBe(
          (WASM_TOOLS_WELL_KNOWN_PATHS[platform] ?? []).includes(path),
        );
  },
);

it("tells Windows hosts that only PATH or the setting selects wasm-tools.exe", () => {
  const steps = wasmToolsInstallSteps("win32");
  expect(steps).toContain("only on PATH");
  expect(steps).toContain("REA_WASM_TOOLS_PATH=C:\\path\\to\\wasm-tools.exe");
  expect(steps).not.toMatch(/\/usr\/|\/opt\//u);
});

it("sends Linux hosts to a directory discovery checks without a setting", () => {
  expect(wasmToolsInstallSteps("linux")).toContain("into /usr/local/bin");
  expect(
    selectWasmToolsCommand(
      { PATH: "/usr/bin" },
      "linux",
      only("/usr/local/bin/wasm-tools"),
    ),
  ).toEqual({
    status: "selected",
    path: "/usr/local/bin/wasm-tools",
    source: "well-known",
  });
});
