import { zipLogicalPath as pythonWheelLogicalPath } from "../zipLogicalPath.js";
import { expect, it } from "vitest";

import {
  expandPythonWheelFilenameTags,
  parsePythonWheelFilename,
  pythonWheelEntryRole,
} from "./wheel.js";

it("reads the components of a wheel file name on either path separator", () => {
  expect(
    parsePythonWheelFilename("/artifacts/demo_pkg-1.2.3-py2.py3-none-any.whl"),
  ).toEqual({
    distribution: "demo_pkg",
    version: "1.2.3",
    build: null,
    python_tags: ["py2", "py3"],
    abi_tags: ["none"],
    platform_tags: ["any"],
  });
  expect(
    parsePythonWheelFilename(
      "C:\\wheels\\demo-1.0-1local-cp312-cp312-win_amd64.WHL",
    ),
  ).toMatchObject({ distribution: "demo", build: "1local" });
});

it.each([
  "/artifacts/demo.zip",
  "/artifacts/demo-1.0.whl",
  "/artifacts/demo-1.0-py3-none.whl",
  // A sixth component is a build tag only when it starts with a digit.
  "/artifacts/demo-1.0-local-py3-none-any.whl",
  "/artifacts/demo-1.0-py3..py2-none-any.whl",
  "/artifacts/a-b-c-d-e-f-g.whl",
])("does not read %s as a wheel file name", (path) => {
  expect(parsePythonWheelFilename(path)).toBeUndefined();
});

it("expands a compressed tag set to every python-abi-platform tag", () => {
  expect(
    expandPythonWheelFilenameTags({
      python_tags: ["py2", "py3"],
      abi_tags: ["none"],
      platform_tags: ["manylinux1_x86_64", "linux_x86_64"],
    }),
  ).toEqual([
    "py2-none-manylinux1_x86_64",
    "py2-none-linux_x86_64",
    "py3-none-manylinux1_x86_64",
    "py3-none-linux_x86_64",
  ]);
});

it.each([
  ["demo-1.0.dist-info/METADATA", "dist-info"],
  ["demo-1.0.dist-info/licenses/vendored/lib.py", "dist-info"],
  ["demo/__init__.py", "python-source"],
  ["demo/__init__.pyi", "python-source"],
  ["demo/__pycache__/x.cpython-312.pyc", "python-bytecode"],
  ["demo/_ext.cpython-312-x86_64-linux-gnu.so", "native-extension"],
  ["demo/_ext.cp312-win_amd64.pyd", "native-extension"],
  ["demo.libs/libgomp-a34b3233.so.1.0.0", "native-extension"],
  ["demo/.dylibs/libz.1.dylib", "native-extension"],
  ["demo-1.0.data/scripts/tool", "data"],
  // A native library staged under .data is still native code.
  ["demo-1.0.data/platlib/demo/_ext.so", "native-extension"],
  ["demo/py.typed", "other"],
  // Only a top-level directory is the metadata directory.
  ["vendor/other-2.0.dist-info/METADATA", "other"],
  ["notes.so.txt", "other"],
] as const)("assigns %s the %s role", (path, role) => {
  expect(pythonWheelEntryRole(path)).toBe(role);
});

it("normalizes separators and a leading current-directory prefix", () => {
  expect(pythonWheelLogicalPath("././demo/__init__.py")).toBe(
    "demo/__init__.py",
  );
  expect(pythonWheelLogicalPath("demo\\a.py")).toBe("demo/a.py");
  expect(pythonWheelLogicalPath("demo/./a.py")).toBe("demo/./a.py");
});
