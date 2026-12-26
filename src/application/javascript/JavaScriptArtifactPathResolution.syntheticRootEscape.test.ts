import { expect, it } from "vitest";
import { inventorySource } from "../../../tests/fixtures/javascriptWorkerSource.js";

import { resolveArtifactPathByContext } from "./JavaScriptArtifactPathResolution.js";
import { JavaScriptJsonDocuments } from "./JavaScriptJsonDocuments.js";

const files = new Map(
  ["app/main.mjs", "shared/window.cjs", "rea-artifact/shared/window.cjs"].map(
    (path) => [path, inventorySource(path)] as const,
  ),
);

const resolve = (declaredPath: string, inventory = files) =>
  resolveArtifactPathByContext({
    declaredPath,
    sourcePath: "app/main.mjs",
    context: "module-specifier",
    moduleKind: "import",
    files: inventory,
    jsonDocuments: new JavaScriptJsonDocuments(),
  });

it.each(["exports", "imports"] as const)(
  "retains above-root traversal assembled by a package %s pattern",
  (mapKind) => {
    const packageFiles = new Map(files);
    packageFiles.set("package.json", {
      ...inventorySource("package.json"),
      kind: "package-json",
      text: {
        included: true,
        value: JSON.stringify({
          name: "fixture",
          [mapKind]: {
            [mapKind === "exports" ? "./*" : "#*"]:
              "./.%*/rea-artifact/shared/window.cjs",
          },
        }),
      },
    });
    expect(
      resolve(mapKind === "exports" ? "fixture/2e" : "#2e", packageFiles),
    ).toMatchObject({ resolution_status: "rejected", resolved_path: null });
  },
);

it.each([
  "../../rea-artifact/shared/window.cjs",
  "../%2e%2e/rea-artifact/shared/window.cjs",
  "%2e%2e/%2e%2e/rea-artifact/shared/window.cjs",
  "../../rea-artifact/shared/../shared/window.cjs",
])(
  "retains above-root traversal before synthetic URL normalization: %s",
  (declaredPath) => {
    expect(resolve(declaredPath)).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
    });
  },
);

it.each([
  ["../shared/window.cjs", "shared/window.cjs"],
  ["./discard%2Fsegment/../../shared/window.cjs", "shared/window.cjs"],
  ["./discard%/../../shared/window.cjs", "shared/window.cjs"],
  ["./%252e%252e/../../shared/window.cjs", "shared/window.cjs"],
  ["../rea-artifact/shared/window.cjs", "rea-artifact/shared/window.cjs"],
])(
  "retains an inside-root URL without banning synthetic-looking names: %s",
  (declaredPath, target) => {
    expect(resolve(declaredPath)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: target,
    });
  },
);
