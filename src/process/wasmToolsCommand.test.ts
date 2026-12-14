import { expect, it } from "vitest";
import { selectWasmToolsCommand } from "./wasmToolsCommand.js";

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
