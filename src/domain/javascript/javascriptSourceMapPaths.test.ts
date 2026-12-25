import { describe, expect, it } from "vitest";

import { resolveJavaScriptSourceMapReference } from "./javascriptSourceMapPaths.js";

describe("source map declared references", () => {
  it("removes URL credentials from the reported source and root", () => {
    const source =
      "https://fixture:secret@cdn.example.test:8443/assets/app.ts?v=1#x";
    expect(
      resolveJavaScriptSourceMapReference(source, null, "app.js.map"),
    ).toMatchObject({
      source_name: "https://cdn.example.test:8443/assets/app.ts?v=1#x",
      resolution: {
        kind: "suffix",
        path: "cdn.example.test:8443/assets/app.ts",
      },
    });
    expect(
      resolveJavaScriptSourceMapReference(
        "app.ts",
        "https://fixture:secret@cdn.example.test:8443/src/",
        "app.js.map",
      ),
    ).toMatchObject({
      source_name: "app.ts",
      source_root: "https://cdn.example.test:8443/src/",
    });
  });

  it("keeps producer-defined virtual source names unchanged", () => {
    expect(
      resolveJavaScriptSourceMapReference(
        "webpack://@scope/pkg/src/index.ts",
        null,
        "app.js.map",
      ),
    ).toMatchObject({
      source_name: "webpack://@scope/pkg/src/index.ts",
    });
  });

  it("keeps package-like source paths unchanged", () => {
    expect(
      resolveJavaScriptSourceMapReference("pkg@1.0/app.ts", null, "app.js.map"),
    ).toMatchObject({
      source_name: "pkg@1.0/app.ts",
      resolution: { kind: "artifact-relative", path: "pkg@1.0/app.ts" },
    });
  });
});
