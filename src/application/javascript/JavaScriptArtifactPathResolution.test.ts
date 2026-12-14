import { describe, expect, it, vi } from "vitest";
import { constants } from "node:buffer";

import {
  resolveArtifactPathByContext,
  type ResolveArtifactPathInput,
} from "./JavaScriptArtifactPathResolution.js";
import { JavaScriptJsonDocuments } from "./JavaScriptJsonDocuments.js";
import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import { artifactLocalIdentity } from "./JavaScriptArtifactGraphContext.js";
import { applicationNodeIdentitySchema } from "../../domain/javascript/javascriptApplicationEvidenceSchemas.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const completeInventoryCoverage = {
  scope: "container-entries",
  status: "complete",
} as const;

const unresolvedPath = (
  status: "not-found" | "unavailable" | "external" | "rejected",
) => ({ resolution_status: status, resolved_path: null });

describe("incomplete inventory lookups", () => {
  it.each(["complete", "unknown"] as const)(
    "qualifies missing candidates before extension fallbacks under %s traversal",
    (status) => {
      const files = fileMap([
        file("app/main.cjs", "root"),
        file("app/target.js", "root"),
      ]);
      const unanalyzedFiles = {
        coverage: { scope: "container-entries" as const, status },
        get: () => undefined,
        hasDirectory: () => false,
      };
      expect(
        resolve({
          declaredPath: "./target",
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files,
          unanalyzedFiles,
        }),
      ).toMatchObject(
        status === "complete"
          ? { resolution_status: "resolved", resolved_path: "app/target.js" }
          : {
              resolution_status: "unavailable",
              resolved_path: null,
              candidate_path: "app/target",
            },
      );
      expect(
        resolve({
          declaredPath: "./target.js",
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files,
          unanalyzedFiles,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/target.js",
      });
      expect(
        resolve({
          declaredPath: "./missing.js",
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files,
          unanalyzedFiles,
        }),
      ).toMatchObject(
        unresolvedPath(status === "complete" ? "not-found" : "unavailable"),
      );
    },
  );
});

describe("Windows CommonJS request classification", () => {
  it.each([
    "..\\shared\\window.cjs",
    ".\\window.cjs",
    "fixture\\window.cjs",
    "C:shared\\window.cjs",
  ])(
    "retains unknown Windows CommonJS request semantics for %s",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file("app/main.cjs", "root"),
            file("app/window.cjs", "root"),
            file("shared/window.cjs", "root"),
          ]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "unavailable",
        resolved_path: null,
      });
    },
  );

  it.each(["node:\\fs", "https:\\example.invalid\\window.cjs"])(
    "does not treat the rejected scheme request %s as an unknown Windows path",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files: fileMap([file("app/main.cjs", "root")]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "rejected",
        resolved_path: null,
      });
    },
  );

  it("keeps NUL, local paths and builtins distinct from unknown Windows syntax", () => {
    const files = fileMap([
      file("app/main.cjs", "root"),
      file("app/window.cjs", "root"),
    ]);
    for (const [declaredPath, status, resolvedPath] of [
      [".\\window\0.cjs", "rejected", null],
      ["./window.cjs", "resolved", "app/window.cjs"],
      ["node:fs", "external", null],
    ] as const)
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files,
        }),
      ).toMatchObject({
        resolution_status: status,
        resolved_path: resolvedPath,
      });
  });
});

describe("relative ESM URL separators", () => {
  it.each([
    ["../shared\\dep.mjs", "resolved", "shared/dep.mjs"],
    ["./..\\..\\outside.mjs", "rejected", null],
    ["./dir%5cdep.mjs", "rejected", null],
    ["./dir%2fdep.mjs", "rejected", null],
    ["./dir\\dep%00.mjs", "rejected", null],
    [".\\dir\\dep.mjs", "rejected", null],
  ] as const)(
    "resolves %s with module URL rules",
    (declaredPath, status, target) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files: fileMap([
            file("app/main.mjs", "root"),
            file("app/dir/dep.mjs", "root"),
            file("shared/dep.mjs", "root"),
            file("outside.mjs", "root"),
          ]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: status,
        resolved_path: target,
      });
    },
  );
});

describe("literal POSIX inventory base segments", () => {
  it.each([
    ["app/\ud800/main.js", "./dep.js", null],
    ["app/\udfff/main.js", "./dep.js", null],
    ["app/\ud800/main.js", "../dep.js", "app/dep.js"],
    ["app/\ud800.js", "./dep.js", "app/dep.js"],
    ["app/😀%literal/main.js", "./dep.js", "app/😀%literal/dep.js"],
    ["app/%2F/main.js", "./dep.js", "app/%2F/dep.js"],
  ] as const)(
    "preserves URL-reference base uncertainty for %j with %s",
    (sourcePath, declaredPath, target) => {
      expect(
        resolve({
          declaredPath,
          sourcePath,
          context: "url-reference",
          files: fileMap([
            file(sourcePath, "root"),
            file(target ?? "app/�/dep.js", "root"),
          ]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolved_path: target,
        resolution_status: target === null ? "unavailable" : "resolved",
      });
    },
  );
  it("validates the final URL after a parent reference removes the encoded base segment", () => {
    expect(
      resolve({
        declaredPath: "../b.js",
        sourcePath: "literal\\dir/a.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files: fileMap([file("b.js", "container")]),
      }),
    ).toMatchObject({ resolution_status: "resolved", resolved_path: "b.js" });
  });
  it.each(
    ["literal\\dir", "resources/app.asar/literal\\dir"].flatMap((directory) =>
      (["import", "require", "compiler-dependent"] as const).map(
        (moduleKind) => ({ directory, moduleKind }),
      ),
    ),
  )(
    "preserves loader-specific admission from $directory with mode $moduleKind",
    ({ directory, moduleKind }) => {
      const sourcePath = `${directory}/a.js`;
      const target = `${directory}/b.js`;
      const files = fileMap([
        file(sourcePath, "container"),
        file(target, "container"),
        file(`${directory.replaceAll("\\", "/")}/b.js`, "container"),
      ]);
      expect(
        resolve({
          declaredPath: "./b.js",
          sourcePath,
          context: "module-specifier",
          moduleKind,
          files,
        }),
      ).toMatchObject({
        resolution_status:
          moduleKind === "require"
            ? "resolved"
            : moduleKind === "import"
              ? "rejected"
              : "unavailable",
        resolved_path: moduleKind === "require" ? target : null,
        ...(moduleKind === "compiler-dependent"
          ? {
              conditional_resolutions: [
                expect.objectContaining({
                  mode: "import",
                  resolution_status: "rejected",
                  resolved_path: null,
                }),
                expect.objectContaining({
                  mode: "require",
                  resolution_status: "resolved",
                  resolved_path: target,
                }),
              ],
            }
          : {}),
      });
    },
  );

  it.each([
    "./bad%5Cb.js",
    "./bad%2Fb.js",
    "./bad%00b.js",
    "./bad%xxb.js",
    ".\\b.js",
  ])(
    "still rejects newly declared unsafe module URL syntax %s inside a literal inventory directory",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "literal\\dir/a.js",
          context: "module-specifier",
          moduleKind: "import",
          files: fileMap([file("literal\\dir/b.js", "container")]),
        }),
      ).toMatchObject(unresolvedPath("rejected"));
    },
  );

  it.each([
    "./discard%5C/../b.js",
    "./discard%2F/../b.js",
    "./discard%00/../b.js",
    "./discard%xx/../b.js",
  ])(
    "still rejects inherited encoded separators after normalizing discarded request segments: %s",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "literal\\dir/a.js",
          context: "module-specifier",
          moduleKind: "import",
          files: fileMap([file("literal\\dir/b.js", "container")]),
        }),
      ).toMatchObject(unresolvedPath("rejected"));
    },
  );
});

describe("runtime host path classification", () => {
  it.each([
    "/discard%2F/../shared/window.cjs",
    "/discard%5C/../shared/window.cjs",
    "/discard%00/../shared/window.cjs",
    "/discard%xx/../shared/window.cjs",
  ])(
    "normalizes discarded absolute URL segments before pathname validation: %s",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files: new Map(),
        }),
      ).toMatchObject(unresolvedPath("unavailable"));
    },
  );
  it("retains unknown URL identity for an unpaired source directory segment", () => {
    expect(
      resolve({
        declaredPath: "./window.cjs",
        sourcePath: "app/\ud800/main.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files: new Map(),
      }),
    ).toMatchObject(unresolvedPath("unavailable"));
  });
  it.each([
    "/shared%2Fwindow.mjs",
    "/shared%5cwindow.mjs",
    "/shared%00window.mjs",
    "/shared%xxwindow.mjs",
  ])(
    "rejects invalid absolute ESM URL path syntax before host lookup: %s",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files: new Map(),
        }),
      ).toMatchObject(unresolvedPath("rejected"));
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files: new Map(),
        }),
      ).toMatchObject(unresolvedPath("unavailable"));
    },
  );
  it("keeps encoded query bytes outside ESM pathname admission", () => {
    expect(
      resolve({
        declaredPath: "/shared/window.mjs?token=%2F#fragment",
        sourcePath: "app/main.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files: new Map(),
      }),
    ).toMatchObject(unresolvedPath("unavailable"));
  });
  it.each(["exact-file", "application-file", "node-entrypoint"] as const)(
    "keeps POSIX and Windows absolute %s paths unavailable before canonical admission",
    (runtimePathKind) => {
      for (const declaredPath of [
        "/opt/app/main.cjs",
        "C:/app/main.cjs",
        "C:\\app\\main.cjs",
        "\\\\server\\share\\main.cjs",
        "//server/share/main.cjs",
        "\\app\\main.cjs",
      ])
        expect(
          resolve({
            declaredPath,
            sourcePath: "app/package.json",
            context: "filesystem-expression",
            runtimePathKind,
            files: fileMap([
              file("opt/app/main.cjs", "root"),
              file("app/main.cjs", "root"),
            ]),
          }),
        ).toMatchObject({
          resolution_status: "unavailable",
          resolved_path: null,
          declared_path: declaredPath,
        });
      expect(
        resolve({
          declaredPath: "C:/app/\0main.cjs",
          sourcePath: "app/main.cjs",
          context: "filesystem-expression",
          runtimePathKind,
          files: new Map(),
        }),
      ).toMatchObject(unresolvedPath("rejected"));
    },
  );
});

describe("artifact URI scheme classification", () => {
  it.each(["entry:prod.cjs", "entry:prod%2Fname.cjs"])(
    "retains package main filename bytes for %s without URI classification",
    (declaredPath) => {
      const files = fileMap([
        file("app/package.json", "root"),
        file(`app/${declaredPath}`, "root"),
      ]);
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/package.json",
          context: "package-entrypoint",
          runtimePathKind: "node-entrypoint",
          files,
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "resolved",
        resolved_path: `app/${declaredPath}`,
      });
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/package.json",
          context: "module-specifier",
          moduleKind: "require",
          files,
        }),
      ).toMatchObject(unresolvedPath("external"));
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/package.json",
          context: "package-entrypoint",
          runtimePathKind: "node-entrypoint",
          files: fileMap([file("app/package.json", "root")]),
        }),
      ).toMatchObject({
        resolution_status: "not-found",
        resolved_path: null,
        candidate_path: `app/${declaredPath}`,
      });
    },
  );

  it.each(["require", "import"] as const)(
    "resolves a colon-bearing dependency package main with the %s loader",
    (moduleKind) => {
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind,
          files: fileMap([
            file("app/main.cjs", "root"),
            file(
              "app/node_modules/fixture/package.json",
              "root",
              '{"main":"entry:prod.cjs"}',
            ),
            file("app/node_modules/fixture/entry:prod.cjs", "root"),
            file("app/node_modules/fixture/index.js", "root"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/node_modules/fixture/entry:prod.cjs",
      });
    },
  );

  it.each(["html-reference", "module-specifier", "url-reference"] as const)(
    "keeps digit-bearing schemes external in %s even when a local file matches",
    (context) => {
      const files = fileMap([
        file("index.html", "root"),
        file("web3:app.js", "root"),
      ]);
      expect(
        resolve({
          declaredPath: "web3:app.js",
          sourcePath: "index.html",
          context,
          files,
        }),
      ).toMatchObject(unresolvedPath("external"));
    },
  );

  it("keeps references under a digit-bearing external base href external", () => {
    const files = fileMap([
      file("index.html", "root"),
      file("web3:assets/app.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "app.js",
        sourcePath: "index.html",
        context: "html-reference",
        htmlBaseHref: "web3:assets/",
        files,
      }),
    ).toMatchObject(unresolvedPath("external"));
  });
});

describe("artifact-local graph identity", () => {
  it("preserves complete long namespace and key values", () => {
    const digest = "a".repeat(64);
    const namespacePrefix = "n".repeat(512);
    const keyPrefix = "k".repeat(4_096);
    const first = artifactLocalIdentity(
      digest,
      `${namespacePrefix}a`,
      `${keyPrefix}a`,
    );
    const second = artifactLocalIdentity(
      digest,
      `${namespacePrefix}b`,
      `${keyPrefix}b`,
    );

    expect(applicationNodeIdentitySchema.parse(first)).toEqual(first);
    expect(applicationNodeIdentitySchema.parse(second)).toEqual(second);
    expect(first.namespace).toBe(`${namespacePrefix}a`);
    expect(first.key).toBe(`${keyPrefix}a`);
    expect(second.namespace).toBe(`${namespacePrefix}b`);
    expect(second.key).toBe(`${keyPrefix}b`);
  });
});

describe("loader-owned path lookup", () => {
  it("applies URL whitespace handling only to ESM lookup and retains declarations", () => {
    const tab = "\t";
    const files = fileMap([
      file("app/entry.mjs", "root"),
      file("app/feature.js", "root"),
      file(`app/tab${tab}name.js`, "root"),
    ]);
    for (const whitespace of ["\t", "\n", "\r"]) {
      const raw = `./fea${whitespace}ture.js`;
      expect(
        resolve({
          declaredPath: raw,
          sourcePath: "app/entry.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({ declared_path: raw, resolved_path: "app/feature.js" });
    }
    expect(
      resolve({
        declaredPath: `./tab${tab}name.js`,
        sourcePath: "app/entry.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({ resolved_path: null });
    expect(
      resolve({
        declaredPath: `./tab${tab}name.js`,
        sourcePath: "app/entry.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({ resolved_path: "app/tab\tname.js" });
    expect(
      resolve({
        declaredPath: "./tab%09name.js",
        sourcePath: "app/entry.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({ resolved_path: "app/tab\tname.js" });
  });
});

describe("loader-specific module suffix lookup", () => {
  it("keeps relative ESM imports exact", () => {
    const files = fileMap([
      file("app/entry.mjs", "root"),
      file("app/feature.js", "root"),
      file("app/directory/index.js", "root"),
      file("app/feature.js.js", "root"),
    ]);
    for (const declaredPath of ["./feature", "./directory"]) {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/entry.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject(unresolvedPath("not-found"));
    }
    expect(
      resolve({
        declaredPath: "./feature.js",
        sourcePath: "app/entry.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({ resolved_path: "app/feature.js" });
  });

  it("does not use .cjs as an extensionless CommonJS probe", () => {
    const files = fileMap([
      file("app/entry.cjs", "root"),
      file("app/feature.cjs", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "./feature",
        sourcePath: "app/entry.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
    expect(
      resolve({
        declaredPath: "./feature.cjs",
        sourcePath: "app/entry.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({ resolved_path: "app/feature.cjs" });
  });

  it("keeps present opaque inventory files distinct from missing module targets", () => {
    const opaque = new Map([
      [
        "app/core.jsc",
        {
          path: "app/core.jsc",
          container_sha256: file("app/entry.cjs", "root").container_sha256,
          sha256: "a".repeat(64),
          bytes: 7,
          inventory_artifact_id: "opaque-core",
        },
      ],
    ]);
    const files = fileMap([file("app/entry.cjs", "root")]);
    const unanalyzedFiles = {
      get: (path: string) => opaque.get(path),
      coverage: completeInventoryCoverage,
      hasDirectory: () => false,
    };
    expect(
      resolve({
        declaredPath: "./core.jsc",
        sourcePath: "app/entry.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
        unanalyzedFiles,
      }),
    ).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      candidate_path: "app/core.jsc",
      limitations: [
        expect.stringContaining(`sha256 ${"a".repeat(64)}, 7 bytes`),
      ],
    });
    expect(
      resolve({
        declaredPath: "./missing.jsc",
        sourcePath: "app/entry.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
        unanalyzedFiles,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
    expect(
      resolve({
        declaredPath: "./core.jsc",
        sourcePath: "app/entry.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
        unanalyzedFiles: {
          ...unanalyzedFiles,
          get: (path: string) =>
            path === "app/core.jsc"
              ? {
                  ...opaque.get(path)!,
                  container_sha256: "b".repeat(64),
                }
              : undefined,
        },
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });
});

describe("unavailable inventoried native add-ons", () => {
  it("retains an inventoried native add-on whose bytes are unavailable", () => {
    const unavailable = {
      path: "app/addon.node",
      container_sha256: file("app/entry.cjs", "root").container_sha256,
      sha256: null,
      bytes: 8192,
      inventory_artifact_id: null,
      inventory_occurrence_id: "missing-addon-occurrence",
      kind: "native-addon" as const,
      hash_status: "unavailable" as const,
      limitations: ["unpacked companion is missing"],
    };
    const result = resolve({
      declaredPath: "./addon.node",
      sourcePath: "app/entry.cjs",
      context: "module-specifier",
      moduleKind: "require",
      files: fileMap([file("app/entry.cjs", "root")]),
      unanalyzedFiles: {
        get: (path) => (path === unavailable.path ? unavailable : undefined),
        coverage: completeInventoryCoverage,
        hasDirectory: () => false,
      },
    });
    expect(result).toMatchObject({
      declared_path: "./addon.node",
      resolution_status: "unavailable",
      candidate_path: "app/addon.node",
      limitations: [
        "unpacked companion is missing",
        expect.stringContaining("inventoried native-addon file"),
      ],
    });
  });
});

describe("unavailable package metadata", () => {
  it("blocks directory fallback until same-container manifests are readable", () => {
    const manifest = {
      path: "app/relative/package.json",
      container_sha256: file("app/main.cjs", "root").container_sha256,
      sha256: null,
      bytes: 28,
      inventory_artifact_id: null,
      inventory_occurrence_id: "missing-relative-manifest",
      kind: "package-json" as const,
      hash_status: "unavailable" as const,
      limitations: ["unpacked manifest companion is missing"],
    };
    const files = fileMap([
      file("app/main.cjs", "root"),
      file("app/main.mjs", "root"),
      file("app/relative/index.js", "root"),
    ]);
    const lookup = {
      get: (path: string) => (path === manifest.path ? manifest : undefined),
      coverage: completeInventoryCoverage,
      hasDirectory: () => false,
    };
    const relativeRequire = resolve({
      declaredPath: "./relative",
      sourcePath: "app/main.cjs",
      context: "module-specifier",
      moduleKind: "require",
      files,
      unanalyzedFiles: lookup,
    });
    expect(relativeRequire).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      limitations: ["unpacked manifest companion is missing"],
    });
    expect(
      resolve({
        declaredPath: "./relative",
        sourcePath: "app/main.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
        unanalyzedFiles: lookup,
      }),
    ).toMatchObject(unresolvedPath("not-found"));

    const restoredFiles = fileMap([
      ...files.values(),
      file("app/relative/package.json", "root", '{"main":"public.js"}'),
      file("app/relative/public.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "./relative",
        sourcePath: "app/main.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files: restoredFiles,
        unanalyzedFiles: lookup,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/relative/public.js",
    });
  });

  it("keeps bare package exports unknown while its manifest is unavailable", () => {
    const containerSha256 = file("app/main.mjs", "root").container_sha256;
    const manifest = {
      path: "app/node_modules/fixture/package.json",
      container_sha256: containerSha256,
      sha256: null,
      bytes: 47,
      inventory_artifact_id: null,
      kind: "package-json" as const,
      hash_status: "unavailable" as const,
      limitations: ["unpacked exports manifest is missing"],
    };
    const files = fileMap([
      file("app/main.cjs", "root"),
      file("app/main.mjs", "root"),
      file("app/node_modules/fixture/index.js", "root"),
      file("app/node_modules/fixture/import.js", "root"),
      file("app/node_modules/fixture/require.js", "root"),
    ]);
    const lookup = {
      get: (path: string) => (path === manifest.path ? manifest : undefined),
      coverage: completeInventoryCoverage,
      hasDirectory: () => false,
    };
    for (const [sourcePath, moduleKind] of [
      ["app/main.cjs", "require"],
      ["app/main.mjs", "import"],
    ] as const)
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath,
          context: "module-specifier",
          moduleKind,
          files,
          unanalyzedFiles: lookup,
        }),
      ).toMatchObject({
        resolution_status: "unavailable",
        resolved_path: null,
        limitations: ["unpacked exports manifest is missing"],
      });

    const restoredFiles = fileMap([
      ...files.values(),
      file(
        manifest.path,
        "root",
        '{"exports":{"import":"./import.js","require":"./require.js"}}',
      ),
    ]);
    for (const [sourcePath, moduleKind, target] of [
      ["app/main.cjs", "require", "app/node_modules/fixture/require.js"],
      ["app/main.mjs", "import", "app/node_modules/fixture/import.js"],
    ] as const)
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath,
          context: "module-specifier",
          moduleKind,
          files: restoredFiles,
          unanalyzedFiles: lookup,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: target,
      });
  });
});

describe("bare package root file lookup", () => {
  it("uses the sibling file only for CommonJS when a package directory also exists", () => {
    const packageDirectory = fileMap([
      file("app/entry.mjs", "root"),
      file("app/node_modules/fixture.js", "root"),
      file("app/node_modules/fixture/package.json", "root", "{}"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture",
        sourcePath: "app/entry.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files: packageDirectory,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
    expect(
      resolve({
        declaredPath: "fixture",
        sourcePath: "app/entry.mjs",
        context: "module-specifier",
        moduleKind: "require",
        files: packageDirectory,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture.js",
    });
  });
});

describe("legacy package main lookup", () => {
  it.each(["import", "require"] as const)(
    "limits %s package-main probes to Node's file extensions",
    (moduleKind) => {
      const files = fileMap([
        file("app/src/entry.js", "root"),
        file(
          "app/node_modules/fixture/package.json",
          "root",
          '{"main":"main"}',
        ),
        file("app/node_modules/fixture/main.cjs", "root"),
        file("app/node_modules/fixture/index.mjs", "root"),
      ]);
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/src/entry.js",
          context: "module-specifier",
          moduleKind,
          files,
        }),
      ).toMatchObject(unresolvedPath("not-found"));
    },
  );
});

describe("legacy package main metadata validation and fallback", () => {
  it.each(
    ["[]", "[{}]", "123", '"root"', "null", "false"].flatMap((text) =>
      (["import", "require", "compiler-dependent"] as const).map(
        (moduleKind) => ({ text, moduleKind }),
      ),
    ),
  )(
    "blocks index fallback for non-object package root $text in $moduleKind mode",
    ({ text, moduleKind }) => {
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/entry.js",
          context: "module-specifier",
          moduleKind,
          files: fileMap([
            file("app/entry.js", "root"),
            file("app/node_modules/fixture/package.json", "root", text),
            file("app/node_modules/fixture/index.js", "root"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: "unavailable",
        resolved_path: null,
        limitations: expect.arrayContaining([
          expect.stringContaining("not valid package JSON"),
        ]),
      });
    },
  );

  it("still rejects non-string package main metadata", () => {
    expect(
      resolve({
        declaredPath: "./package",
        sourcePath: "app/entry.js",
        context: "filesystem-expression",
        files: fileMap([
          file("app/entry.js", "root"),
          file("app/package/package.json", "root", '{"main":false}'),
          file("app/package/index.js", "root"),
        ]),
      }),
    ).toMatchObject(unresolvedPath("unavailable"));
  });
});

describe("CommonJS bare package ancestor lookup", () => {
  it.each([
    ["absent metadata", undefined],
    ["empty metadata", "{}"],
  ] as const)(
    "handles %s before an ancestor package for both loaders",
    (_name, packageJson) => {
      const files = fileMap([
        file("app/src/entry.js", "root"),
        file("app/src/node_modules/fixture/placeholder.js", "root"),
        ...(packageJson === undefined
          ? []
          : [
              file(
                "app/src/node_modules/fixture/package.json",
                "root",
                packageJson,
              ),
            ]),
        file("app/node_modules/fixture/index.js", "root"),
      ]);
      const input = {
        declaredPath: "fixture",
        sourcePath: "app/src/entry.js",
        context: "module-specifier",
        files,
      } as const;
      expect(resolve({ ...input, moduleKind: "require" })).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/node_modules/fixture/index.js",
      });
      expect(resolve({ ...input, moduleKind: "import" })).toMatchObject(
        unresolvedPath("not-found"),
      );
    },
  );
});

describe("CommonJS bare package subpath ancestor lookup", () => {
  it.each([
    ["absent subpath", undefined, true],
    ["empty subpath metadata", "{}", true],
    ["truthy missing subpath main", '{"main":"missing"}', false],
  ] as const)(
    "handles %s before an ancestor package for both loaders",
    (_name, packageJson, commonJsUsesAncestor) => {
      const files = fileMap([
        file("app/src/entry.js", "root"),
        file("app/src/node_modules/fixture/placeholder.js", "root"),
        ...(packageJson === undefined
          ? []
          : [
              file(
                "app/src/node_modules/fixture/parser/package.json",
                "root",
                packageJson,
              ),
              file(
                "app/src/node_modules/fixture/parser/placeholder.js",
                "root",
              ),
            ]),
        file("app/node_modules/fixture/parser.js", "root"),
      ]);
      const commonJsResolution = resolve({
        declaredPath: "fixture/parser",
        sourcePath: "app/src/entry.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      });
      expect(commonJsResolution).toMatchObject({
        resolved_path: commonJsUsesAncestor
          ? "app/node_modules/fixture/parser.js"
          : null,
      });
      const esmResolution = resolve({
        declaredPath: "fixture/parser",
        sourcePath: "app/src/entry.js",
        context: "module-specifier",
        moduleKind: "import",
        files,
      });
      expect(esmResolution.resolved_path).toBeNull();
    },
  );
});

describe("CommonJS bare package exhausted lookup", () => {
  it.each([
    ["empty main", "fixture", '{"main":""}', "app/src/node_modules/fixture"],
    [
      "missing subpath",
      "fixture/parser",
      "{}",
      "app/src/node_modules/fixture/parser",
    ],
  ] as const)(
    "preserves not-found for an exhausted %s lookup",
    (_name, declaredPath, packageJson, packageDirectory) => {
      const files = fileMap([
        file("app/src/entry.js", "root"),
        file("app/src/node_modules/fixture/package.json", "root", packageJson),
        file(`${packageDirectory}/placeholder.js`, "root"),
      ]);
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/src/entry.js",
          context: "module-specifier",
          moduleKind: "require",
          files,
        }),
      ).toMatchObject(unresolvedPath("not-found"));
    },
  );
});

describe("logical path identity", () => {
  it("resolves an NFD relative import to the NFC inventory path and rejects a root escape", () => {
    const nfc = "caf\u00e9".normalize("NFC");
    const nfd = nfc.normalize("NFD");
    const files = fileMap([
      file("dir/index.js", "root"),
      file(`dir/${nfc}.js`, "root"),
    ]);
    expect(
      resolve({
        declaredPath: `./${nfd}.js`,
        sourcePath: "dir/index.js",
        context: "module-specifier",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: `dir/${nfc}.js`,
    });
    expect(
      resolve({
        declaredPath: "../escape.js",
        sourcePath: "index.js",
        context: "module-specifier",
        files,
      }),
    ).toMatchObject(unresolvedPath("rejected"));
  });
});

describe("contextual JavaScript artifact path resolution", () => {
  it.each([
    ["main.js", "app/main.js"],
    ["./main.js", "app/main.js"],
    ["src/main", "app/src/main.cjs"],
    ["entry", "app/entry/start.mjs"],
    ["fallback", "app/fallback/index.ts"],
  ])("resolves package entrypoint %s", (declaredPath, expected) => {
    const files = fileMap([
      file("app/package.json", "root"),
      file("app/main.js", "root"),
      file("app/src/main.cjs", "root"),
      file("app/entry/package.json", "root", '{"main":"start"}'),
      file("app/entry/start.mjs", "root"),
      file("app/fallback/index.ts", "root"),
    ]);

    expect(
      resolve({
        declaredPath,
        sourcePath: "app/package.json",
        context: "package-entrypoint",
        files,
      }),
    ).toMatchObject({
      resolution_context: "package-entrypoint",
      resolution_status: "resolved",
      resolved_path: expected,
      limitations: [],
    });
  });

  it("resolves dirname-derived bare paths but keeps bare module specifiers external", () => {
    const files = fileMap([
      file("app/main.js", "root"),
      file("app/preload.js", "root"),
    ]);
    const base = {
      declaredPath: "preload.js",
      sourcePath: "app/main.js",
      files,
    } as const;

    expect(
      resolve({ ...base, context: "filesystem-expression" }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/preload.js",
    });
    expect(resolve({ ...base, context: "module-specifier" })).toMatchObject(
      unresolvedPath("external"),
    );
  });

  it.each(["node:fs", "electron", "../../escape.js", "%2e%2e/escape.js"])(
    "fails closed for unsafe or external module declaration %s",
    (declaredPath) => {
      const result = resolve({
        declaredPath,
        sourcePath: "app/main.js",
        context: "module-specifier",
        files: fileMap([file("app/main.js", "root")]),
      });
      expect(result.resolved_path).toBeNull();
      expect(["external", "rejected"]).toContain(result.resolution_status);
      expect(result.limitations.length).toBeGreaterThan(0);
    },
  );

  it("does not cross nested ASAR container identities", () => {
    const files = fileMap([
      file("app.asar/main.js", "asar-a"),
      file("app.asar/preload.js", "asar-b"),
    ]);

    expect(
      resolve({
        declaredPath: "preload.js",
        sourcePath: "app.asar/main.js",
        context: "filesystem-expression",
        files,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });

  it("resolves an inventoried path of more than 5,000 characters", () => {
    const declaredPath = `./${"a".repeat(5_000)}.js`;
    const expectedPath = `app/${declaredPath.slice(2)}`;
    const files = fileMap([
      file("app/consumer.js", "root"),
      file(expectedPath, "root"),
    ]);

    expect(
      resolve({
        declaredPath,
        sourcePath: "app/consumer.js",
        context: "module-specifier",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: expectedPath,
      limitations: [],
    });
  });
});

describe("ESM module URL path decoding", () => {
  it.each([
    ["./a%2eb.mjs", "app/esm/a.b.mjs"],
    ["./sub/%2e%2e/x.mjs", "app/esm/x.mjs"],
  ])(
    "decodes confined URL path %s before artifact lookup",
    (declaredPath, target) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/esm/entry.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files: fileMap([
            file("app/esm/entry.mjs", "root"),
            file("app/esm/a.b.mjs", "root"),
            file("app/esm/x.mjs", "root"),
          ]),
        }),
      ).toMatchObject({
        resolved_path: target,
        resolution_status: "resolved",
      });
    },
  );

  it("rejects encoded separators and paths escaping the artifact root", () => {
    const files = fileMap([
      file("app/esm/entry.mjs", "root"),
      file("app/esm/x.mjs", "root"),
    ]);
    for (const declaredPath of ["./sub%2fx.mjs", "../../../escape.mjs"]) {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/esm/entry.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({
        resolved_path: null,
        resolution_status: "rejected",
      });
    }
  });
});

describe("JavaScript file URL resolution", () => {
  it("keeps absolute file URL modules unavailable without a host mapping", () => {
    const files = fileMap([file("assets/app.js", "root")]);
    for (const declaredPath of [
      "file:///assets/app.js#entry",
      "FILE:///assets/app.js?token=%2F#entry",
    ]) {
      expect(
        resolve({
          declaredPath,
          sourcePath: "main.js",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "unavailable",
        resolved_path: null,
      });
    }

    for (const declaredPath of [
      "file:///assets%2Fapp.js",
      "file:///assets%2\nFapp.js",
    ]) {
      expect(
        resolve({
          declaredPath,
          sourcePath: "main.js",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject(unresolvedPath("rejected"));
    }

    expect(
      resolve({
        declaredPath: "file:/assets/app.js",
        sourcePath: "main.js",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject(unresolvedPath("unavailable"));
  });
});

describe("contextual JavaScript package path resolution", () => {
  it("follows a long chain of package entrypoints", () => {
    const files = fileMap([
      file("app/consumer.js", "root"),
      file(
        "app/node_modules/pkg-1/package.json",
        "root",
        '{"main":"../pkg-2"}',
      ),
      file(
        "app/node_modules/pkg-2/package.json",
        "root",
        '{"main":"../pkg-3"}',
      ),
      file(
        "app/node_modules/pkg-3/package.json",
        "root",
        '{"main":"../pkg-4"}',
      ),
      file(
        "app/node_modules/pkg-4/package.json",
        "root",
        '{"main":"../pkg-5"}',
      ),
      file(
        "app/node_modules/pkg-5/package.json",
        "root",
        '{"main":"../pkg-6"}',
      ),
      file(
        "app/node_modules/pkg-6/package.json",
        "root",
        '{"main":"entry.js"}',
      ),
      file("app/node_modules/pkg-6/entry.js", "root"),
    ]);

    expect(
      resolve({
        declaredPath: "pkg-1",
        sourcePath: "app/consumer.js",
        context: "module-specifier",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/pkg-6/entry.js",
      limitations: [],
    });
  });

  it("keeps an inventoried but unreadable directory package unavailable", () => {
    const files = fileMap([
      file("app/package.json", "root"),
      file("app/entry/package.json", "root", null),
    ]);

    expect(
      resolve({
        declaredPath: "entry",
        sourcePath: "app/package.json",
        context: "package-entrypoint",
        files,
      }),
    ).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      limitations: [expect.stringContaining("text is unavailable")],
    });
  });

  it("resolves nearest inventoried bare packages with import/require conditions", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({
          exports: {
            ".": {
              import: "./esm.mjs",
              require: "./cjs.cjs",
              default: "./fallback.js",
            },
          },
        }),
      ),
      file("app/node_modules/fixture/esm.mjs", "root"),
      file("app/node_modules/fixture/cjs.cjs", "root"),
      file("app/node_modules/fixture/fallback.js", "root"),
      file("app/node_modules/fixture/hidden.js", "root"),
      file("app/node_modules/fs/index.js", "root"),
    ]);

    expect(resolveFromConsumer("fixture", "import", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/esm.mjs",
    });
    expect(resolveFromConsumer("fixture", "require", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/cjs.cjs",
    });
    expect(resolveFromConsumer("fs", "require", files)).toMatchObject(
      unresolvedPath("external"),
    );
    expect(
      resolveFromConsumer("fixture/hidden.js", "import", files),
    ).toMatchObject({
      resolution_status: "external",
      resolved_path: null,
      limitations: [
        expect.stringContaining("declares no exports target for subpath"),
      ],
    });
  });
});

describe("scoped package directory and specifier resolution", () => {
  it("resolves CommonJS bare scoped package directory to index or package main", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file("app/node_modules/@scope/index.js", "root"),
      file(
        "app/node_modules/@scope-main/package.json",
        "root",
        JSON.stringify({ main: "entry.js" }),
      ),
      file("app/node_modules/@scope-main/entry.js", "root"),
    ]);

    expect(resolveFromConsumer("@scope", "require", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/@scope/index.js",
    });

    expect(resolveFromConsumer("@scope/", "require", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/@scope/index.js",
    });

    expect(resolveFromConsumer("@scope-main", "require", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/@scope-main/entry.js",
    });

    expect(resolveFromConsumer("@scope-main/", "require", files)).toMatchObject(
      {
        resolution_status: "resolved",
        resolved_path: "app/node_modules/@scope-main/entry.js",
      },
    );
  });

  it("distinguishes CommonJS scoped exports from ESM loader-owned export and specifier errors", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/@scope/package.json",
        "root",
        JSON.stringify({
          exports: {
            ".": "./selected.js",
          },
        }),
      ),
      file("app/node_modules/@scope/selected.js", "root"),
      file("app/node_modules/@scope/index.js", "root"),
    ]);

    // CommonJS require("@scope") resolves root exports
    expect(resolveFromConsumer("@scope", "require", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/@scope/selected.js",
    });

    // CommonJS require("@scope/") does not match "." subpath exports
    expect(resolveFromConsumer("@scope/", "require", files)).toMatchObject(
      unresolvedPath("external"),
    );

    // ESM import "@scope" without trailing slash is an invalid module specifier
    expect(resolveFromConsumer("@scope", "import", files)).toMatchObject(
      unresolvedPath("external"),
    );

    // ESM import "@scope/" with trailing slash resolves root exports
    expect(resolveFromConsumer("@scope/", "import", files)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/@scope/selected.js",
    });

    // Truly invalid scoped specifiers stay external
    expect(resolveFromConsumer("@", "require", files)).toMatchObject(
      unresolvedPath("external"),
    );

    expect(resolveFromConsumer("@/", "require", files)).toMatchObject(
      unresolvedPath("external"),
    );
  });
});

const packageExportPatternCases = [
  {
    name: "matching",
    exports: { "./*": "./*.cjs" },
    request: "fixture/window",
    status: "resolved",
  },
  {
    name: "matching trailing slash",
    exports: { "./*": "./*.cjs" },
    request: "fixture/window/",
    status: "not-found",
  },
  {
    name: "trailing slash ignores exact null before pattern",
    exports: { "./*": "./*.cjs", "./window/": null },
    request: "fixture/window/",
    status: "not-found",
  },
  {
    name: "trailing slash exact key without pattern",
    exports: { "./window/": "./window.cjs" },
    request: "fixture/window/",
    status: "external",
  },
  {
    name: "trailing slash matching null",
    exports: { "./*": null },
    request: "fixture/window/",
    status: "external",
  },
  {
    name: "nonmatching",
    exports: { "./other/*": "./*.cjs" },
    request: "fixture/window",
    status: "external",
  },
  {
    name: "suffix mismatch",
    exports: { "./*.js": "./*.cjs" },
    request: "fixture/window.cjs",
    status: "external",
  },
  {
    name: "empty match",
    exports: { "./*end": "./*.cjs" },
    request: "fixture/end",
    status: "external",
  },
  {
    name: "multiple stars",
    exports: { "./*/*": "./*.cjs" },
    request: "fixture/deep/window",
    status: "external",
  },
  {
    name: "exact before pattern",
    exports: { "./*": "./*.cjs", "./window": "./window.cjs" },
    request: "fixture/window",
    status: "resolved",
  },
  {
    name: "exact null before pattern",
    exports: { "./*": "./*.cjs", "./window": null },
    request: "fixture/window",
    status: "external",
  },
  {
    name: "matching null",
    exports: { "./*": null },
    request: "fixture/window",
    status: "external",
  },
  {
    name: "overlapping null prefix",
    exports: { "./*": "./*.cjs", "./private/*": null },
    request: "fixture/private/window",
    status: "external",
  },
  {
    name: "overlapping null suffix",
    exports: { "./*": "./*.cjs", "./*.hidden": null },
    request: "fixture/window.hidden",
    status: "external",
  },
  {
    name: "overlapping value prefix",
    exports: { "./*": null, "./public/*": "./*.cjs" },
    request: "fixture/public/window",
    status: "resolved",
  },
  {
    name: "inactive pattern condition",
    exports: { "./*": { browser: "./*.cjs" } },
    request: "fixture/window",
    status: "external",
  },
  {
    name: "conditional null",
    exports: { "./*": { node: null, default: "./*.cjs" } },
    request: "fixture/window",
    status: "external",
  },
];

describe("package exports subpath encapsulation", () => {
  it.each(packageExportPatternCases)(
    "keeps $name exports patterns distinct from deterministic encapsulation",
    ({ exports, request, status }) => {
      for (const moduleKind of ["import", "require"] as const) {
        expect(
          resolve({
            declaredPath: request,
            sourcePath: "app/main.cjs",
            context: "module-specifier",
            moduleKind,
            files: fileMap([
              file("app/main.cjs", "root"),
              file(
                "app/node_modules/fixture/package.json",
                "root",
                JSON.stringify({ exports }),
              ),
              file("app/node_modules/fixture/window.cjs", "root"),
            ]),
          }),
        ).toMatchObject({
          resolution_status: status,
          resolved_path:
            status === "resolved"
              ? "app/node_modules/fixture/window.cjs"
              : null,
        });
      }
    },
  );
  it("keeps subpaths encapsulated when only a root target is exported", () => {
    expect(
      resolveFixtureParserSubpath(JSON.stringify({ exports: "./index.cjs" }), [
        "index.cjs",
        "parser.cjs",
      ]),
    ).toMatchObject({
      resolution_status: "external",
      resolved_path: null,
      limitations: [expect.stringContaining("a root target only")],
    });
  });

  it("blocks subpaths with an explicit null target", () => {
    expect(
      resolveFixtureParserSubpath(
        JSON.stringify({
          exports: { ".": "./index.cjs", "./parser": null },
        }),
        ["index.cjs"],
      ),
    ).toMatchObject({
      resolution_status: "external",
      resolved_path: null,
      limitations: [expect.stringContaining("explicit null exports target")],
    });
  });
});

describe("package subpath directory ownership", () => {
  it.each([
    {
      boundary: "implicit directory in the source container",
      container: "root",
    },
    { boundary: "unmapped foreign container", container: "other" },
    { boundary: "sibling prefix with a package-name file", container: null },
    {
      boundary: "archive escape to an implicit ancestor directory",
      container: null,
      archive: true,
    },
  ])(
    "resolves a package subpath across $boundary",
    ({ container, archive }) => {
      const near = "app/src/node_modules/fixture";
      const ancestor = "app/node_modules/fixture/parser.js";
      const sourcePath = archive
        ? "app/bundle.asar/consumer.js"
        : "app/src/consumer.js";
      const files = fileMap([
        file(sourcePath, archive ? "archive" : "root"),
        file(`${near}.js`, "root"),
        file(`${near}-extra/parser.js`, "root"),
        file(ancestor, "root"),
        ...(container === null ? [] : [file(`${near}/parser.js`, container)]),
      ]);
      const indexed = {
        coverage: completeInventoryCoverage,
        get: () => undefined,
        hasDirectory: () => false,
        filePathsBelow: (directory: string) =>
          [...files.keys()].filter((path) => path.startsWith(`${directory}/`)),
      };
      for (const lookup of [undefined, indexed])
        for (const [moduleKind, declaredPath] of [
          ["require", "fixture/parser"],
          ["import", "fixture/parser.js"],
        ] as const)
          expect(
            resolve({
              declaredPath,
              sourcePath,
              context: "module-specifier",
              moduleKind,
              files,
              ...(lookup === undefined ? {} : { unanalyzedFiles: lookup }),
            }),
          ).toMatchObject({
            resolution_status: "resolved",
            resolved_path:
              container === "root" ? `${near}/parser.js` : ancestor,
          });
    },
  );

  it.each([
    ["malformed", "{", "not valid package JSON"],
    ["unavailable", null, "text is unavailable"],
  ])("preserves %s nested directory failures", (_name, text, reason) => {
    const files = fileMap([
      file("app/consumer.js", "root"),
      file("app/node_modules/fixture/package.json", "root", "{}"),
      file("app/node_modules/fixture/parser/package.json", "root", text),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/parser",
        sourcePath: "app/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      declared_path: "fixture/parser",
      resolution_context: "module-specifier",
      resolved_path: null,
      resolution_status: "unavailable",
      limitations: [expect.stringContaining(reason)],
    });
  });

  it("does not recurse through a cyclic nested main during CommonJS lookup", () => {
    const files = fileMap([
      file("app/consumer.js", "root"),
      file("app/node_modules/fixture/package.json", "root", "{}"),
      file(
        "app/node_modules/fixture/parser/package.json",
        "root",
        '{"main":"."}',
      ),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/parser",
        sourcePath: "app/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });
});

describe("package subpath legacy lookup and metadata failures", () => {
  it("resolves CommonJS legacy subpath files and indexes without exports", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        '{"main":"./index.cjs"}',
      ),
      file("app/node_modules/fixture/direct.js", "root"),
      file("app/node_modules/fixture/explicit.cjs", "root"),
      file("app/node_modules/fixture/folder/index.js", "root"),
    ]);

    expect(
      resolveFromConsumer("fixture/direct", "require", files),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/direct.js",
    });
    expect(
      resolveFromConsumer("fixture/explicit.cjs", "require", files),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/explicit.cjs",
    });
    expect(
      resolveFromConsumer("fixture/folder", "require", files),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/folder/index.js",
    });
  });

  it("rejects subpath metadata that mixes subpath and condition keys", () => {
    expect(
      resolveFixtureParserSubpath(
        JSON.stringify({
          exports: { "./parser": "./parser.cjs", node: "./index.cjs" },
        }),
        ["parser.cjs"],
      ),
    ).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
      limitations: [expect.stringContaining("mixes subpath keys")],
    });
  });

  it("reports malformed subpath package metadata as unavailable", () => {
    expect(resolveFixtureParserSubpath("{", ["parser.cjs"])).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      limitations: [expect.stringContaining("not valid package JSON")],
    });
  });

  it("reports unavailable metadata text for subpath resolution", () => {
    expect(resolveFixtureParserSubpath(null, ["parser.cjs"])).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      limitations: [expect.stringContaining("text is unavailable")],
    });
  });
});

describe("legacy subpath separator and backslash refusals", () => {
  // Node 22, 24, and 26 reject a bare ES module specifier whose subpath
  // percent-decodes to a path separator with ERR_INVALID_MODULE_SPECIFIER,
  // CommonJS never percent-decodes, and CommonJS on the POSIX ground truth
  // treats a backslash as a literal filename character. None of these may
  // produce an edge into the package.
  it("does not resolve legacy subpaths that hide separators or backslashes", () => {
    const files = fileMap([
      file("src/importer.mjs", "root"),
      file("src/importer.cjs", "root"),
      file(
        "node_modules/legacy/package.json",
        "root",
        '{"name":"legacy","main":"lib.js"}',
      ),
      file("node_modules/legacy/lib.js", "root"),
      file("node_modules/legacy/sub/y.js", "root"),
      file("node_modules/legacy/sub%5cy.js", "root"),
      file("node_modules/legacy/foo.bar.js", "root"),
    ]);
    for (const declaredPath of [
      "legacy/sub%2fy.js",
      "legacy/sub%5cy.js",
      "legacy/..%2foutside.js",
    ])
      expect(
        resolve({
          declaredPath,
          sourcePath: "src/importer.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({ resolution_status: "rejected", resolved_path: null });
    expect(
      resolve({
        declaredPath: "legacy/sub\\y.js",
        sourcePath: "src/importer.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({ resolution_status: "unavailable", resolved_path: null });
    // Encoded separators are refused, but an encoded dot inside one segment
    // stays loadable, and CommonJS keeps percent escapes literal.
    expect(
      resolve({
        declaredPath: "legacy/foo%2ebar.js",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "node_modules/legacy/foo.bar.js",
    });
    expect(
      resolve({
        declaredPath: "legacy/sub%5cy.js",
        sourcePath: "src/importer.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "node_modules/legacy/sub%5cy.js",
    });
  });

  // Node 24.15 rejects an ES module specifier whose package name contains a
  // backslash with ERR_INVALID_MODULE_SPECIFIER; self-reference must not
  // borrow the enclosing package's exports target.
  it("rejects an ESM self-reference whose package name contains a backslash", () => {
    const files = fileMap([
      file("src/importer.mjs", "root"),
      file(
        "package.json",
        "root",
        JSON.stringify({ name: "bad\\name", exports: "./safe.js" }),
      ),
      file("safe.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "bad\\name",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({ resolution_status: "rejected", resolved_path: null });
  });
});

describe("legacy ESM URL normalization", () => {
  it("normalizes legacy encoded dot segments while retaining URL directory form", () => {
    const files = fileMap([
      file("src/importer.mjs", "root"),
      file("node_modules/legacy/package.json", "root", '{"name":"legacy"}'),
      file("node_modules/legacy/feature.js", "root"),
      file("node_modules/outside.js", "root"),
    ]);
    for (const [declaredPath, resolvedPath, commonJsMatches] of [
      ["legacy/%2e/feature.js", "node_modules/legacy/feature.js", false],
      [
        "legacy/child/%2e%2e/feature.js",
        "node_modules/legacy/feature.js",
        false,
      ],
      [
        "legacy/child/%2\te%2\te/feature.js",
        "node_modules/legacy/feature.js",
        false,
      ],
      [
        "legacy/child/.%2\nE/feature.js",
        "node_modules/legacy/feature.js",
        false,
      ],
      ["legacy/%2e%2e/outside.js", "node_modules/outside.js", false],
      [
        "legacy/hidden%2f/../feature.js",
        "node_modules/legacy/feature.js",
        true,
      ],
      [
        "legacy/hidden%5c/../feature.js",
        "node_modules/legacy/feature.js",
        true,
      ],
    ] as const) {
      expect(
        resolve({
          declaredPath,
          sourcePath: "src/importer.mjs",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: resolvedPath,
      });
      expect(
        resolve({
          declaredPath,
          sourcePath: "src/importer.mjs",
          context: "module-specifier",
          moduleKind: "require",
          files,
        }),
      ).toMatchObject({
        resolution_status: commonJsMatches ? "resolved" : "not-found",
        resolved_path: commonJsMatches ? resolvedPath : null,
      });
    }
    expect(
      resolve({
        declaredPath: "legacy/feature.js/%2e",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
      limitations: [expect.stringContaining("URL directory form")],
    });
  });
});

const separatorAdmissionFiles = (): ReturnType<typeof fileMap> =>
  fileMap([
    file("src/importer.mjs", "root"),
    file("src/importer.cjs", "root"),
    file(
      "node_modules/gp/package.json",
      "root",
      JSON.stringify({
        name: "gp",
        exports: { "./a%2fb": "./safe.js", "./x%5cy": "./safe.js" },
      }),
    ),
    file("node_modules/gp/safe.js", "root"),
    file(
      "node_modules/fixture-app8/package.json",
      "root",
      JSON.stringify({
        name: "fixture-app8",
        exports: { "./plain/*": "./safe.js" },
      }),
    ),
    file("node_modules/fixture-app8/safe.js", "root"),
    file(
      "node_modules/fixture-app/package.json",
      "root",
      JSON.stringify({
        name: "fixture-app",
        exports: { "./bs/*": "./src/bs/*.js" },
      }),
    ),
    file("node_modules/fixture-app/src/bs/a/ok.js", "root"),
  ]);

describe("bare specifier separator and backslash admissions", () => {
  // Node only refuses encoded separators on legacy subpaths. An exports key
  // may hold the encoded separator verbatim, a pattern capture may carry one
  // when the target never interpolates it, and a raw backslash follows the
  // file URL's special-scheme rule as a separator — Node 22, 24, and 26
  // resolve all of those, so none may lose their edge.
  it.each(["import", "require"] as const)(
    "admits %s specifiers whose separators belong to exports lookup",
    (moduleKind) => {
      const files = separatorAdmissionFiles();
      for (const declaredPath of [
        "gp/a%2fb",
        "gp/x%5cy",
        "fixture-app8/plain/a%2fb",
        "fixture-app8/plain/..%2fx",
        `fixture-app/bs/a\\ok`,
      ])
        expect(
          resolve({
            declaredPath,
            sourcePath:
              moduleKind === "import" ? "src/importer.mjs" : "src/importer.cjs",
            context: "module-specifier",
            moduleKind,
            files,
          }),
        ).toMatchObject({
          resolution_status: "resolved",
          resolved_path: declaredPath.startsWith("gp/")
            ? "node_modules/gp/safe.js"
            : declaredPath.startsWith("fixture-app8/")
              ? "node_modules/fixture-app8/safe.js"
              : "node_modules/fixture-app/src/bs/a/ok.js",
        });
    },
  );

  it("still refuses encoded separators substituted into a star target, like Node", () => {
    // Substituting an encoded separator into a star target still refuses,
    // like Node's ERR_INVALID_MODULE_SPECIFIER for the rewritten URL, while
    // an ordinary escape decodes to its file.
    const files = fileMap([
      file("src/importer.mjs", "root"),
      file(
        "node_modules/star/package.json",
        "root",
        JSON.stringify({ name: "star", exports: { "./x/*": "./src/*.js" } }),
      ),
      file("node_modules/star/src/a%5cb.js", "root"),
      file("node_modules/star/src/today.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "star/x/a%5cb",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({ resolution_status: "rejected", resolved_path: null });
    expect(
      resolve({
        declaredPath: "star/x/to%64ay",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "node_modules/star/src/today.js",
    });
  });

  // Node 22, 24, and 26 resolve a raw backslash in a legacy ESM subpath as a
  // file-URL separator and resolve a CommonJS self-reference whose own name
  // carries one; the import side of the name keeps refusing.
  it("follows Node on raw backslashes in legacy subpaths and self names", () => {
    const files = fileMap([
      file("src/importer.mjs", "root"),
      file("src/importer.cjs", "root"),
      file(
        "node_modules/legacy/package.json",
        "root",
        '{"name":"legacy","main":"lib.js"}',
      ),
      file("node_modules/legacy/lib.js", "root"),
      file("node_modules/legacy/sub/y.js", "root"),
      file(
        "package.json",
        "root",
        JSON.stringify({ name: "bad\\name", exports: "./safe.js" }),
      ),
      file("safe.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "legacy/sub\\y.js",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "node_modules/legacy/sub/y.js",
    });
    expect(
      resolve({
        declaredPath: "legacy/sub\\y.js",
        sourcePath: "src/importer.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({ resolution_status: "unavailable", resolved_path: null });
    expect(
      resolve({
        declaredPath: "bad\\name",
        sourcePath: "src/importer.cjs",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "safe.js",
    });
    expect(
      resolve({
        declaredPath: "bad\\name",
        sourcePath: "src/importer.mjs",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({ resolution_status: "rejected", resolved_path: null });
  });
});

describe("generic package entry heuristics", () => {
  it.each([
    ['{"main":"actual.cjs","module":"bundler.mjs"}', "actual.cjs"],
    ['{"module":"bundler.mjs"}', "bundler.mjs"],
  ])(
    "preserves generic entry heuristics without a module kind for %s",
    (metadata, entry) => {
      const files = fileMap([
        file("app/consumer.js", "root"),
        file("app/node_modules/fixture/package.json", "root", metadata),
        file("app/node_modules/fixture/actual.cjs", "root"),
        file("app/node_modules/fixture/bundler.mjs", "root"),
        file("app/node_modules/fixture/index.js", "root"),
      ]);
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/consumer.js",
          context: "module-specifier",
          files,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: `app/node_modules/fixture/${entry}`,
      });
    },
  );
});

describe("package exports exact targets", () => {
  it.each([
    ["./file", "app/node_modules/fixture/file.js"],
    ["./folder", "app/node_modules/fixture/folder/index.js"],
  ])(
    "resolves exports target %s only to that exact file",
    (target, nearMiss) => {
      const files = fileMap([
        file("app/consumer.js", "root"),
        file(
          "app/node_modules/fixture/package.json",
          "root",
          JSON.stringify({ exports: target }),
        ),
        file(nearMiss, "root"),
      ]);
      for (const moduleKind of ["import", "require"] as const) {
        const resolution = resolve({
          declaredPath: "fixture",
          sourcePath: "app/consumer.js",
          context: "module-specifier",
          moduleKind,
          files,
        });
        expect(resolution).toMatchObject(unresolvedPath("not-found"));
        expect(resolution.limitations.join(" ")).toContain(
          "exports targets are exact files",
        );
      }
    },
  );
});

describe("package import alias resolution", () => {
  it("resolves an alias from a nested file through the enclosing package root", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#config": "./config.cjs" },
      }),
      "src/main.js": "",
      "config.cjs": "",
    });
    expect(
      resolve({
        declaredPath: "#config",
        sourcePath: "src/main.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "config.cjs",
    });
  });

  it("keeps package import aliases available for runtime entrypoints", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#worker": "./worker.js" },
      }),
      "main.cjs": "",
      "worker.js": "",
    });
    expect(
      resolve({
        declaredPath: "#worker",
        sourcePath: "main.cjs",
        context: "module-specifier",
        files,
        runtimePathKind: "exact-file",
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "worker.js",
      declared_path: "#worker",
    });
  });

  it("does not inherit an ancestor imports map across a nested package.json", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#config": "./root.cjs" },
      }),
      "root.cjs": "",
      "node_modules/fixture/package.json": "{}",
      "node_modules/fixture/index.js": "",
    });
    const outcome = resolve({
      declaredPath: "#config",
      sourcePath: "node_modules/fixture/index.js",
      context: "module-specifier",
      moduleKind: "require",
      files,
    });
    expect(outcome).toMatchObject(unresolvedPath("external"));
    expect(outcome.limitations.join(" ")).toContain(
      "node_modules/fixture/package.json",
    );
    expect(outcome.limitations.join(" ")).not.toContain("root.cjs");
  });
});

describe("package import alias target selection", () => {
  it("selects import and require conditions from an imports target", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: {
          "#config": {
            import: "./config.mjs",
            require: "./config.cjs",
            default: "./fallback.js",
          },
        },
      }),
      "main.js": "",
      "config.mjs": "",
      "config.cjs": "",
      "fallback.js": "",
    });
    expect(
      resolve({
        declaredPath: "#config",
        sourcePath: "main.js",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }).resolved_path,
    ).toBe("config.mjs");
    expect(
      resolve({
        declaredPath: "#config",
        sourcePath: "main.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }).resolved_path,
    ).toBe("config.cjs");
  });

  it("resolves array import targets at their first string entry", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#config": [{ import: "./missing.mjs" }, "./config.cjs"] },
      }),
      "main.js": "",
      "config.cjs": "",
    });
    expect(
      resolve({
        declaredPath: "#config",
        sourcePath: "main.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "config.cjs",
    });
  });
});

describe("package import alias patterns", () => {
  it("resolves wildcard import aliases through pattern keys", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#internal/*": "./src/*.js" },
      }),
      "main.js": "",
      "src/util.js": "",
    });
    const outcome = resolve({
      declaredPath: "#internal/util",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "src/util.js",
    });
  });

  it("prefers an exact alias over a matching pattern key", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: {
          "#config": "./config.cjs",
          "#c*": "./pattern.cjs",
        },
      }),
      "main.js": "",
      "config.cjs": "",
      "pattern.cjs": "",
    });
    const outcome = resolve({
      declaredPath: "#config",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "require",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "config.cjs",
    });
  });
});

describe("package import alias pattern refusals", () => {
  it("preserves a literal star in an import pattern capture", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#internal/*": "./src/*.js" },
      }),
      "main.js": "",
      "src/*.js": "",
    });
    const outcome = resolve({
      declaredPath: "#internal/*",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "src/*.js",
    });
  });

  it("names the expanded recursive target a pattern alias selects", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#internal/*": "#other/*" },
      }),
      "main.js": "",
    });
    const outcome = resolve({
      declaredPath: "#internal/db",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
    });
    expect(outcome.limitations.join(" ")).toContain("#other/db");
  });

  it("refuses an import pattern capture that escapes the package", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#internal/*": "./*" },
      }),
      "main.js": "",
    });
    const outcome = resolve({
      declaredPath: "#internal/../escape",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
    });
    expect(outcome.limitations.join(" ")).toContain("forbidden path segment");
  });

  it("leaves recursive and external-package import targets unresolved", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#loop": "#config", "#dep": "fixture" },
      }),
      "main.js": "",
      "node_modules/fixture/index.js": "",
    });
    const recursive = resolve({
      declaredPath: "#loop",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "require",
      files,
    });
    const external = resolve({
      declaredPath: "#dep",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "require",
      files,
    });
    expect(recursive).toMatchObject(unresolvedPath("unavailable"));
    expect(recursive.limitations.join(" ")).toMatch(/recursive/i);
    expect(external).toMatchObject(unresolvedPath("unavailable"));
    expect(external.limitations.join(" ")).toMatch(/external-package/i);
  });

  it("rejects reserved hash specifiers", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#config": "./config.cjs" },
      }),
      "main.js": "",
      "config.cjs": "",
    });
    expect(
      resolve({
        declaredPath: "#",
        sourcePath: "main.js",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject(unresolvedPath("rejected"));
  });

  it("does not use a foreign-container enclosing package.json", () => {
    const files = fileMap([
      file(
        "package.json",
        "other",
        JSON.stringify({ imports: { "#config": "./config.cjs" } }),
      ),
      file("main.js", "root"),
      file("config.cjs", "root"),
    ]);
    const outcome = resolve({
      declaredPath: "#config",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "require",
      files,
    });
    expect(outcome).toMatchObject(unresolvedPath("unavailable"));
    expect(outcome.limitations.join(" ")).toContain("container boundary");
  });
});

describe("directory package entrypoint precedence", () => {
  it.each([
    ["require", '{"main":"actual.cjs"}', "actual.cjs"],
    ["require", '{"exports":{"require":"./actual.cjs"}}', "actual.cjs"],
    ["import", '{"exports":{"import":"./actual.mjs"}}', "actual.mjs"],
  ] as const)(
    "prefers declared %s entrypoints over index files",
    (moduleKind, metadata, entry) => {
      const files = fileMap([
        file("app/consumer.js", "root"),
        file("app/node_modules/fixture/package.json", "root", metadata),
        file(`app/node_modules/fixture/${entry}`, "root"),
        file("app/node_modules/fixture/index.js", "root"),
      ]);
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/consumer.js",
          context: "module-specifier",
          moduleKind,
          files,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: `app/node_modules/fixture/${entry}`,
      });
    },
  );

  it.each(["{}", '{"main":"."}'])(
    "preserves index fallback for package metadata %s",
    (metadata) => {
      const files = fileMap([
        file("app/consumer.js", "root"),
        file("app/entry/package.json", "root", metadata),
        file("app/entry/index.js", "root"),
      ]);
      expect(
        resolve({
          declaredPath: "./entry",
          sourcePath: "app/consumer.js",
          context: "module-specifier",
          moduleKind: "require",
          files,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/entry/index.js",
      });
    },
  );

  it.each([null, "{"])(
    "keeps unreadable or invalid metadata explicit even when an index exists",
    (metadata) => {
      const files = fileMap([
        file("app/consumer.js", "root"),
        file("app/entry/package.json", "root", metadata),
        file("app/entry/index.js", "root"),
      ]);
      expect(
        resolve({
          declaredPath: "./entry",
          sourcePath: "app/consumer.js",
          context: "module-specifier",
          moduleKind: "require",
          files,
        }),
      ).toMatchObject(unresolvedPath("unavailable"));
    },
  );

  it("does not replace a missing exports target with an index", () => {
    const files = fileMap([
      file("app/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        '{"exports":"./missing.js"}',
      ),
      file("app/node_modules/fixture/index.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture",
        sourcePath: "app/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });

  it("keeps direct files ahead of a relative directory package", () => {
    const files = fileMap([
      file("app/consumer.js", "root"),
      file("app/entry.js", "root"),
      file("app/entry/package.json", "root", '{"main":"actual.js"}'),
      file("app/entry/actual.js", "root"),
      file("app/entry/index.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "./entry",
        sourcePath: "app/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/entry.js",
    });
  });

  it("retains cycle diagnostics for generic package-entrypoint inference", () => {
    const files = fileMap([
      file("app/package.json", "root"),
      file("app/a/package.json", "root", '{"main":"../b"}'),
      file("app/b/package.json", "root", '{"main":"../a"}'),
    ]);
    expect(
      resolve({
        declaredPath: "./a",
        sourcePath: "app/package.json",
        context: "package-entrypoint",
        files,
      }),
    ).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      limitations: [expect.stringContaining("cycle")],
    });
  });
});

describe("TypeScript NodeNext emitted-extension resolution", () => {
  const container = "container";

  it.each([
    ["./ui/Button.js", "src/ui/Button.tsx"],
    ["./cfg.mjs", "src/cfg.mts"],
    ["./legacy.cjs", "src/legacy.cts"],
  ] as const)(
    "resolves %s to its TypeScript source counterpart",
    (specifier, target) => {
      const files = fileMap([
        file("src/main.ts", container),
        file(target, container, "export const value = 1;"),
      ]);
      expect(
        resolve({
          declaredPath: specifier,
          sourcePath: "src/main.ts",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({ resolution_status: "resolved", resolved_path: target });
    },
  );
});

describe("TypeScript declaration fallback ownership", () => {
  const container = "container";

  it("prefers a present runtime file and keeps the fallback off for JS callers", () => {
    const files = fileMap([
      file("src/main.ts", container),
      file("src/dep.js", container),
      file("src/dep.ts", container),
      file("src/js-main.js", container),
    ]);
    expect(
      resolve({
        declaredPath: "./dep.js",
        sourcePath: "src/main.ts",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "src/dep.js",
    });
    expect(
      resolve({
        declaredPath: "./dep.js",
        sourcePath: "src/js-main.js",
        context: "module-specifier",
        moduleKind: "import",
        files: fileMap([
          file("src/js-main.js", container),
          file("src/dep.ts", container),
        ]),
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });

  it("does not apply the mapping to URL resources or package export targets", () => {
    const urlFiles = fileMap([
      file("src/main.ts", container),
      file("src/asset.ts", container),
    ]);
    expect(
      resolve({
        declaredPath: "asset.js",
        sourcePath: "src/main.ts",
        context: "url-reference",
        files: urlFiles,
      }),
    ).toMatchObject(unresolvedPath("not-found"));

    const packageFiles = fileMap([
      file("src/main.ts", container),
      file(
        "src/node_modules/fixture/package.json",
        container,
        '{"exports":"./dep.js"}',
      ),
      file("src/node_modules/fixture/dep.ts", container),
    ]);
    expect(
      resolve({
        declaredPath: "fixture",
        sourcePath: "src/main.ts",
        context: "module-specifier",
        moduleKind: "import",
        files: packageFiles,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });

  it("does not substitute source counterparts for directory or index resolution", () => {
    const files = fileMap([
      file("src/main.ts", container),
      file("src/lib/index.ts", container),
    ]);
    expect(
      resolve({
        declaredPath: "./lib.js",
        sourcePath: "src/main.ts",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject(unresolvedPath("not-found"));
  });

  it("resolves an emitted dotfile name within its own directory", () => {
    const files = fileMap([
      file("src/main.ts", container),
      file("src/.ts", container),
    ]);
    expect(
      resolve({
        declaredPath: "./.js",
        sourcePath: "src/main.ts",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "src/.ts",
    });
  });
});

describe("url-reference directory and empty-segment semantics", () => {
  it.each([
    "./worker.js/.",
    "./worker.js/child/..",
    "./worker.js/",
    "/dist/worker.js/.",
    "./worker.js/.?cache=1#entry",
  ])("keeps directory-form URLs distinct from files: %s", (declaredPath) => {
    for (const context of ["url-reference", "html-reference"] as const)
      expect(
        resolve({
          declaredPath,
          sourcePath: "dist/app.mjs",
          context,
          files: fileMap([file("dist/worker.js", "root")]),
        }),
        context,
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "not-found",
        resolved_path: null,
      });
  });

  it.each([
    ["./nested//worker.js", null, "dist/nested/worker.js"],
    ["./nested//../worker.js", "dist/nested/worker.js", "dist/worker.js"],
  ])(
    "keeps empty URL path segments significant: %s",
    (declaredPath, urlPath, commonJsPath) => {
      // A dot segment removes the preceding empty segment, never `nested`.
      const input = {
        declaredPath,
        sourcePath: "dist/app.mjs",
        files: fileMap([
          file("dist/worker.js", "root"),
          file("dist/nested/worker.js", "root"),
        ]),
      };
      const urlResolution = {
        resolution_status: urlPath === null ? "unavailable" : "resolved",
        resolved_path: urlPath,
      };
      for (const context of ["url-reference", "html-reference"] as const)
        expect(resolve({ ...input, context }), context).toMatchObject(
          urlResolution,
        );
      expect(
        resolve({
          ...input,
          context: "module-specifier",
          moduleKind: "import",
        }),
      ).toMatchObject(urlResolution);
      // CommonJS keeps filesystem path semantics.
      expect(
        resolve({
          ...input,
          context: "module-specifier",
          moduleKind: "require",
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: commonJsPath,
      });
    },
  );

  it.each([
    ["./nested/.././worker.js?cache=1#entry", "dist/worker.js"],
    ["./.worker.js", "dist/.worker.js"],
  ])("resolves exact file URLs with dots: %s", (declaredPath, resolvedPath) => {
    expect(
      resolve({
        declaredPath,
        sourcePath: "dist/app.mjs",
        context: "url-reference",
        files: fileMap([file(resolvedPath, "root")]),
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: resolvedPath,
    });
  });
});

describe("suffix-only non-runtime URL references", () => {
  it.each(["", "?cache=1", "#worker"])(
    "rejects URL reference %s without a path or known base document",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "dist/app.mjs",
          context: "url-reference",
          files: fileMap([file("dist/app.mjs", "root")]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "rejected",
        resolved_path: null,
      });
    },
  );
});

describe("url-reference JavaScript artifact path resolution", () => {
  it.each([
    ["C|?cache=1#entry", "dist/C|"],
    ["/c:/worker.js", "c:/worker.js"],
    ["/./c|/worker.js", "c|/worker.js"],
    ["../c|/worker.js", "c|/worker.js"],
    ["/nested/../c|/worker.js", "c|/worker.js"],
    ["c|/../worker.js", "dist/worker.js"],
  ])("leaves drive-letter URL paths unresolved: %s", (declaredPath, decoy) => {
    const resolution = resolve({
      declaredPath,
      sourcePath: "dist/app.mjs",
      context: "url-reference",
      files: fileMap([file(decoy, "root")]),
    });
    expect(resolution).toMatchObject({
      declared_path: declaredPath,
      resolution_status: "unavailable",
      resolved_path: null,
    });
    expect(resolution.limitations.length).toBeGreaterThan(0);
  });

  it.each([
    ["./c|/worker.js", "dist/c|/worker.js"],
    ["c|name/worker.js", "dist/c|name/worker.js"],
    ["/%63|/worker.js", "c|/worker.js"],
    ["/c%3A/worker.js", "c:/worker.js"],
  ])(
    "retains non-drive URL path identities: %s",
    (declaredPath, resolvedPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "dist/app.mjs",
          context: "url-reference",
          files: fileMap([file(resolvedPath, "root")]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "resolved",
        resolved_path: resolvedPath,
      });
    },
  );

  it.each(["?value=", "#value="])(
    "admits the pathname independently of its %s suffix",
    (suffix) => {
      for (const value of ["%2F", "%2E", "%5C", "%00", "%FF", "\\", "\0"]) {
        const declaredPath = `./worker.js${suffix}${value}`;
        expect(
          resolve({
            declaredPath,
            sourcePath: "dist/app.js",
            context: "url-reference",
            files: fileMap([file("dist/worker.js", "root")]),
          }),
          declaredPath,
        ).toMatchObject({
          declared_path: declaredPath,
          resolution_status: "resolved",
          resolved_path: "dist/worker.js",
        });
      }
    },
  );

  it.each([
    "app\0.js.map?valid=1",
    "nested\\worker.js#valid",
    "app%00.js.map",
    "app%FF.js.map",
    "app%C0%AF.js.map",
    "app%2ejs.map",
    "nested%2fworker.js",
    "nested%5cworker.js",
    "h\nttp://[",
    "../../outside.js.map",
    "../../outside/.",
  ])("rejects an inadmissible URL path: %s", (declaredPath) => {
    const resolution = resolve({
      declaredPath,
      sourcePath: "dist/app.js",
      context: "url-reference",
      files: fileMap([
        file("dist/app.js.map", "root"),
        file("dist/nested/worker.js", "root"),
      ]),
    });
    expect(resolution).toMatchObject({
      declared_path: declaredPath,
      resolution_context: "url-reference",
      resolution_status: "rejected",
      resolved_path: null,
    });
    expect(resolution.limitations.length).toBeGreaterThan(0);
  });

  it("resolves sibling paths and rejects external URL forms", () => {
    const files = fileMap([
      file("dist/app.js", "root"),
      file("dist/app.js.map", "root"),
      file("dist/worker.js", "root"),
    ]);

    expect(
      resolve({
        declaredPath: "app.js.map",
        sourcePath: "dist/app.js",
        context: "url-reference",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "dist/app.js.map",
    });
    expect(
      resolve({
        declaredPath: "app.js.map?v=1#section",
        sourcePath: "dist/app.js",
        context: "url-reference",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "dist/app.js.map",
    });
    expect(
      resolve({
        declaredPath: "//cdn.example.com/app.js.map",
        sourcePath: "dist/app.js",
        context: "url-reference",
        files,
      }),
    ).toMatchObject(unresolvedPath("external"));
    expect(
      resolve({
        declaredPath: "https://cdn.example.com/app.js.map",
        sourcePath: "dist/app.js",
        context: "url-reference",
        files,
      }),
    ).toMatchObject(unresolvedPath("external"));
  });
});

describe("package URL opaque base identity", () => {
  // Logical inventory paths can retain lone surrogates that portable filesystem
  // fixtures cannot preserve. Include replacement-character and placeholder decoys.
  it.each(["exports", "imports"] as const)(
    "checks surviving opaque segments after %s target expansion",
    (mapKind) => {
      for (const [directory, target, capture, resolvedPath] of [
        ["app/pkg-\ud800", "./.%*/safe.js", "2e", "app/safe.js"],
        [
          "app/pkg-\ud800",
          `./.%*/safe.js#${Array.from({ length: 1000 }, (_, index) => `rea-opaque-${index}`).join(",")}`,
          "2e",
          "app/safe.js",
        ],
        [
          "app/r*a-opaque-0/pkg-\ud800",
          "./.%2*/safe.js",
          "e",
          "app/rea-opaque-0/safe.js",
        ],
        [
          "app/pkg-\ud800",
          "./.%*/safe.js",
          "2e/rea-opaque-0",
          "app/rea-opaque-0/safe.js",
        ],
        [
          "app/pkg-\ud800",
          "./.%*/rea-op\taque-0/safe.js",
          "2e",
          "app/rea-opaque-0/safe.js",
        ],
        ["app/pkg-\ud800", "./safe-*.js", "2e", null],
        ["app/pkg-\ud800", "./safe.js", "2e", null],
        ["app/outer-\ud800/pkg-\udfff", "./.%*/safe.js", "2e", null],
        [
          "app/outer-\ud800/pkg-\udfff",
          "./.%*/.%*/safe.js",
          "2e",
          "app/safe.js",
        ],
        [
          "app/rea-opaque-0/pkg-\ud800",
          "./.%*/safe.js",
          "2e",
          "app/rea-opaque-0/safe.js",
        ],
      ] as const) {
        const files = aliasFiles({
          [`${directory}/package.json`]: JSON.stringify({
            name: "fixture",
            [mapKind]: {
              [mapKind === "imports" ? "#x/*" : "./x/*"]: {
                default: [target, "./fallback.js"],
              },
            },
          }),
          [`${directory}/main.js`]: "",
          [`${directory}/safe.js`]: "",
          [`${directory}/safe-2e.js`]: "",
          [`${directory}/fallback.js`]: "",
          "app/safe.js": "",
          "app/pkg-\ufffd/safe.js": "",
          "app/rea-opaque-0/safe.js": "",
          "app/rea-opaque-0/safe-2e.js": "",
          "app/rea-opaque-0/fallback.js": "",
        });
        const declaredPath = `${mapKind === "imports" ? "#x" : "fixture/x"}/${capture}`;
        for (const moduleKind of ["import", "require"] as const) {
          const result = resolve({
            declaredPath,
            sourcePath: `${directory}/main.js`,
            context: "module-specifier",
            moduleKind,
            files,
          });
          expect(
            result,
            JSON.stringify({ directory, target, declaredPath, moduleKind }),
          ).toMatchObject({
            declared_path: declaredPath,
            resolution_status:
              resolvedPath === null ? "unavailable" : "resolved",
            resolved_path: resolvedPath,
          });
          expect(
            result.limitations.join(" ").includes("unpaired UTF-16 surrogate"),
          ).toBe(resolvedPath === null);
        }
      }
    },
  );

  it("retains opaque-base admission for exact package targets", () => {
    const directory = "app/pkg-\ud800";
    const files = aliasFiles({
      [`${directory}/package.json`]: JSON.stringify({
        name: "fixture",
        exports: { ".": "./safe.js" },
        imports: { "#safe": "./safe.js" },
      }),
      [`${directory}/main.js`]: "",
      "app/pkg-\ufffd/safe.js": "",
      "app/rea-opaque-0/safe.js": "",
    });
    for (const declaredPath of ["fixture", "#safe"])
      for (const moduleKind of ["import", "require"] as const)
        expect(
          resolve({
            declaredPath,
            sourcePath: `${directory}/main.js`,
            context: "module-specifier",
            moduleKind,
            files,
          }),
        ).toMatchObject({
          resolution_status: "unavailable",
          resolved_path: null,
          limitations: [expect.stringContaining("unpaired UTF-16 surrogate")],
        });
  });

  it("shares the survival check with legacy ESM subpaths", () => {
    const files = aliasFiles({
      "app/pkg-\ud800/main.js": "",
      "app/pkg-\ud800/node_modules/legacy/package.json": "{}",
      "app/safe.js": "",
      "app/rea-opaque-0/safe.js": "",
    });
    for (const [declaredPath, status, path] of [
      ["legacy/../../../safe.js", "resolved", "app/safe.js"],
      ["legacy/../../safe.js", "unavailable", null],
      [
        "legacy/../../../rea-opaque-0/safe.js",
        "resolved",
        "app/rea-opaque-0/safe.js",
      ],
    ] as const)
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/pkg-\ud800/main.js",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({ resolution_status: status, resolved_path: path });
  });
});

describe("package exports pattern keys", () => {
  it.each([
    { mapKind: "exports", target: "./*", request: "fixture/x/feature.js/" },
    { mapKind: "exports", target: "./*/", request: "fixture/x/feature.js" },
    { mapKind: "imports", target: "./*/", request: "#x/feature.js" },
  ] as const)(
    "retains directory form for $mapKind pattern target $target",
    ({ mapKind, target, request }) => {
      const files = aliasFiles({
        "package.json": JSON.stringify({
          name: "fixture",
          [mapKind]: {
            [mapKind === "imports" ? "#x/*" : "./x/*"]: [target, "./safe.js"],
          },
        }),
        "main.js": "",
        "feature.js": "",
        "safe.js": "",
      });
      for (const moduleKind of ["import", "require"] as const)
        expect(
          resolve({
            declaredPath: request,
            sourcePath: "main.js",
            context: "module-specifier",
            moduleKind,
            files,
          }),
        ).toMatchObject({
          resolution_status: moduleKind === "import" ? "rejected" : "not-found",
          resolved_path: null,
          limitations: [expect.stringContaining("URL has directory form")],
        });
    },
  );
  it.each(["imports", "exports"] as const)(
    "preserves a Node-selected normalized pattern URL outside its %s package",
    (mapKind) => {
      const files = fileMap([
        file("app/pkg/main.js", "root"),
        file(
          "app/pkg/package.json",
          "root",
          JSON.stringify({
            name: "fixture",
            [mapKind]: {
              [mapKind === "imports" ? "#x/*" : "./x/*"]: "./.%*/secret.js",
            },
          }),
        ),
        file("app/secret.js", "root"),
      ]);
      for (const moduleKind of ["import", "require"] as const) {
        const outcome = resolve({
          declaredPath: mapKind === "imports" ? "#x/2e" : "fixture/x/2e",
          sourcePath: "app/pkg/main.js",
          context: "module-specifier",
          moduleKind,
          files,
        });
        expect(outcome).toMatchObject({
          resolution_status: "resolved",
          resolved_path: "app/secret.js",
        });
      }
    },
  );

  it.each(["imports", "exports"] as const)(
    "rejects an expanded %s URL outside the retained artifact root",
    (mapKind) => {
      const files = fileMap([
        file("main.js", "root"),
        file(
          "package.json",
          "root",
          JSON.stringify({
            name: "fixture",
            [mapKind]: {
              [mapKind === "imports" ? "#x/*" : "./x/*"]:
                "./.%*/outside-the-artifact.js",
            },
          }),
        ),
        file("outside-the-artifact.js", "root"),
      ]);
      for (const moduleKind of ["import", "require"] as const) {
        const outcome = resolve({
          declaredPath: mapKind === "imports" ? "#x/2e" : "fixture/x/2e",
          sourcePath: "main.js",
          context: "module-specifier",
          moduleKind,
          files,
        });
        expect(outcome).toMatchObject({
          resolution_status: "rejected",
          resolved_path: null,
        });
        expect(outcome.limitations.join(" ")).toContain(
          "escapes the retained artifact root",
        );
        expect(outcome.limitations.join(" ")).toContain(
          "./.%*/outside-the-artifact.js",
        );
        expect(outcome.limitations.join(" ")).toContain(
          "./.%2e/outside-the-artifact.js",
        );
      }
    },
  );
});

describe("package exports pattern key selection", () => {
  it("substitutes a simple wildcard key into its target", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*": "./dist/*.js" } }),
      ),
      file("app/node_modules/fixture/dist/feature.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/feature",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/dist/feature.js",
    });
  });

  it("prefers an exact key over a matching pattern key", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({
          exports: { "./*": "./fallback/*", "./feature": "./exact.cjs" },
        }),
      ),
      file("app/node_modules/fixture/exact.cjs", "root"),
      file("app/node_modules/fixture/fallback/feature.cjs", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/feature",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/exact.cjs",
    });
  });

  it("selects the pattern key with the longest prefix", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({
          exports: {
            "./*": "./fallback/*.cjs",
            "./internal/*": "./src/*.cjs",
          },
        }),
      ),
      file("app/node_modules/fixture/fallback/internal/x.cjs", "root"),
      file("app/node_modules/fixture/src/x.cjs", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/internal/x",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/src/x.cjs",
    });
  });

  it("decodes encoded dots assembled inside a pattern target filename", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*": "./dist/foo%*bar.js" } }),
      ),
      file("app/node_modules/fixture/dist/foo.bar.js", "root"),
    ]);
    for (const moduleKind of ["import", "require"] as const)
      expect(
        resolve({
          declaredPath: "fixture/2e",
          sourcePath: "app/src/consumer.js",
          context: "module-specifier",
          moduleKind,
          files,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/node_modules/fixture/dist/foo.bar.js",
      });
  });

  it("rewrites extensions through pattern suffixes", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*.js": "./src/*.ts" } }),
      ),
      file("app/node_modules/fixture/src/util.ts", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/util.js",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/src/util.ts",
    });
  });
});

describe("package exports pattern safety", () => {
  it("selects conditions under pattern keys", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({
          exports: {
            "./x/*": { import: "./esm/*.mjs", require: "./cjs/*.cjs" },
          },
        }),
      ),
      file("app/node_modules/fixture/esm/a.mjs", "root"),
      file("app/node_modules/fixture/cjs/a.cjs", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/x/a",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "import",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/esm/a.mjs",
    });
    expect(
      resolve({
        declaredPath: "fixture/x/a",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/cjs/a.cjs",
    });
  });

  it("refuses a pattern capture that escapes the package", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*": "./*" } }),
      ),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/../evil",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
    });
  });

  it("refuses a pattern capture naming node_modules", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*": "./*" } }),
      ),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/node_modules/x",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
    });
  });

  it("reports a missing expanded target without index fallback", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*": "./dist/*.js" } }),
      ),
      file("app/node_modules/fixture/dist/a/index.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/a",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "not-found",
      resolved_path: null,
      limitations: [expect.stringContaining("exports targets are exact files")],
    });
  });
});

describe("package exports pattern captures", () => {
  it("keeps dollar sequences in the capture literal", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./*": "./src/*.js" } }),
      ),
      file("app/node_modules/fixture/src/dollar/$&.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/dollar/$&",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/src/dollar/$&.js",
    });
  });

  it("refuses a forbidden capture even when the target has no star", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({ exports: { "./nostar/*": "./src/safe.js" } }),
      ),
      file("app/node_modules/fixture/src/safe.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/nostar/node_modules/x",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
      limitations: [expect.stringContaining("pattern capture")],
    });
  });

  it("does not match a pattern key with an empty capture", () => {
    const files = fileMap([
      file("app/src/consumer.js", "root"),
      file(
        "app/node_modules/fixture/package.json",
        "root",
        JSON.stringify({
          exports: { "./empty*.js": "./src/empty/.js", "./*": "./dist/*.js" },
        }),
      ),
      file("app/node_modules/fixture/dist/empty.js.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "fixture/empty.js",
        sourcePath: "app/src/consumer.js",
        context: "module-specifier",
        moduleKind: "require",
        files,
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/node_modules/fixture/dist/empty.js.js",
    });
  });
});

describe("package import alias pattern captures", () => {
  it("keeps dollar sequences in the capture literal", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#dollar/*": "./src/dollar/*.js" },
      }),
      "main.js": "",
      "src/dollar/$&.js": "",
    });
    const outcome = resolve({
      declaredPath: "#dollar/$&",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "src/dollar/$&.js",
    });
  });

  it("refuses a forbidden capture even when the target has no star", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#nostar/*": "./src/safe.mjs" },
      }),
      "main.js": "",
      "src/safe.mjs": "",
    });
    const outcome = resolve({
      declaredPath: "#nostar/node_modules/x",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
      limitations: [expect.stringContaining("pattern capture")],
    });
  });

  it("refuses a backslash-separated capture escape", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#x/*": "./src/safe.mjs" },
      }),
      "main.js": "",
      "src/safe.mjs": "",
    });
    const outcome = resolve({
      declaredPath: "#x/..\\child",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
    });
  });

  it("does not launder a non-relative target through capture substitution", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "#*": ".*" },
      }),
      "main.js": "",
      "safe.js": "",
    });
    const outcome = resolve({
      declaredPath: "#/safe.js",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
    });
    expect(outcome.resolved_path).not.toBe("safe.js");
  });

  it("rejects a directory URL when a hashless pattern capture truncates its pathname", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "*": "./src/*.js" },
      }),
      "main.js": "",
      "src/#foo.js": "",
    });
    const outcome = resolve({
      declaredPath: "#foo",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
      limitations: [expect.stringContaining("URL has directory form")],
    });
    expect(outcome.resolved_path).not.toBe("src/#foo.js");
  });

  it("follows a hashless pattern key to a file when the target ignores the capture", () => {
    const files = aliasFiles({
      "package.json": JSON.stringify({
        imports: { "*": "./safe.js" },
      }),
      "main.js": "",
      "safe.js": "",
    });
    const outcome = resolve({
      declaredPath: "#foo",
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "import",
      files,
    });
    expect(outcome).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "safe.js",
    });
  });
});

describe("module-backed package main host paths", () => {
  it.each([
    ["sub\\entry.cjs", "unavailable", null],
    ["sub/entry.cjs", "resolved", "app/node_modules/fixture/sub/entry.cjs"],
  ] as const)(
    "preserves dependency main host semantics for %s",
    (main, status, expected) => {
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file("app/main.cjs", "root"),
            file(
              "app/node_modules/fixture/package.json",
              "root",
              JSON.stringify({ main }),
            ),
            file("app/node_modules/fixture/sub/entry.cjs", "root"),
            file("app/node_modules/fixture/index.js", "root"),
          ]),
        }),
      ).toMatchObject({ resolution_status: status, resolved_path: expected });
    },
  );

  it.each(
    [
      "/shared/window.cjs",
      "C:/shared/window.cjs",
      "\\\\host\\share\\window.cjs",
    ].flatMap((main) => [true, false].map((direct) => ({ main, direct }))),
  )(
    "retains host main $main before logical lookup (direct=$direct)",
    ({ main, direct }) => {
      expect(
        resolve({
          declaredPath: direct ? main : "fixture",
          sourcePath: direct
            ? "app/node_modules/fixture/package.json"
            : "app/main.cjs",
          context: direct ? "package-entrypoint" : "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file("app/main.cjs", "root"),
            file(
              "app/node_modules/fixture/package.json",
              "root",
              JSON.stringify({ main }),
            ),
            file("shared/window.cjs", "root"),
            file("app/node_modules/fixture/index.js", "root"),
          ]),
        }),
      ).toMatchObject({
        declared_path: direct ? main : "fixture",
        resolution_status: "unavailable",
        resolved_path: null,
      });
    },
  );

  it.each(["entry.cjs", "./entry.cjs"])(
    "preserves relative package main lookup for %s",
    (main) => {
      expect(
        resolve({
          declaredPath: "fixture",
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file("app/main.cjs", "root"),
            file(
              "app/node_modules/fixture/package.json",
              "root",
              JSON.stringify({ main }),
            ),
            file("app/node_modules/fixture/entry.cjs", "root"),
            file("app/node_modules/fixture/index.js", "root"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/node_modules/fixture/entry.cjs",
      });
    },
  );

  it.each([true, false])(
    "keeps NUL package mains rejected (direct=%s)",
    (direct) => {
      const main = "/shared/\0window.cjs";
      expect(
        resolve({
          declaredPath: direct ? main : "fixture",
          sourcePath: direct ? "app/package.json" : "app/main.cjs",
          context: direct ? "package-entrypoint" : "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file("app/main.cjs", "root"),
            file(
              "app/node_modules/fixture/package.json",
              "root",
              JSON.stringify({ main }),
            ),
            file("app/node_modules/fixture/index.js", "root"),
          ]),
        }),
      ).toMatchObject(unresolvedPath("rejected"));
    },
  );
});

const jsonDocuments = new JavaScriptJsonDocuments();
const resolve = (input: Omit<ResolveArtifactPathInput, "jsonDocuments">) =>
  resolveArtifactPathByContext({ ...input, jsonDocuments });

const resolveFromConsumer = (
  declaredPath: string,
  moduleKind: NonNullable<ResolveArtifactPathInput["moduleKind"]>,
  files: ResolveArtifactPathInput["files"],
) =>
  resolve({
    declaredPath,
    sourcePath: "app/src/consumer.js",
    context: "module-specifier",
    moduleKind,
    files,
  });

const fileMap = (files: readonly JavaScriptArtifactFile[]) =>
  new Map(files.map((value) => [value.path, value]));

const file = (
  path: string,
  container: string,
  text: string | null = "",
): JavaScriptArtifactFile => ({
  path,
  container_sha256: container.padEnd(64, "0").slice(0, 64),
  sha256: path.padEnd(64, "0").slice(0, 64),
  bytes: text?.length ?? 0,
  inventory_artifact_id: `artifact-${path}`,
  kind: path.endsWith("package.json") ? "package-json" : "javascript",
  unpacked: false,
  text:
    text === null
      ? { included: false, reason: "invalid-utf8" }
      : { included: true, value: text },
});

const resolveFixtureParserSubpath = (
  metadata: string | null,
  members: readonly string[],
) =>
  resolveFromConsumer(
    "fixture/parser",
    "require",
    fileMap([
      file("app/src/consumer.js", "root"),
      file("app/node_modules/fixture/package.json", "root", metadata),
      ...members.map((name) =>
        file(`app/node_modules/fixture/${name}`, "root"),
      ),
    ]),
  );

const aliasFiles = (
  entries: Readonly<Record<string, string | null>>,
): ReturnType<typeof fileMap> =>
  fileMap(
    Object.entries(entries).map(([path, text]) =>
      file(path, "root", text ?? ""),
    ),
  );

describe("exact HTML resource resolution", () => {
  it("prefers an exact extensionless resource and retains URL suffix handling", () => {
    const files = fileMap([
      file("renderer/index.html", "root"),
      file("assets/app", "root"),
      file("assets/app.js", "root"),
      file("assets/app/index.js", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "./app?cache=1#v2",
        sourcePath: "renderer/index.html",
        context: "html-reference",
        htmlBaseHref: "/assets/",
        files,
      }),
    ).toMatchObject({
      declared_path: "./app?cache=1#v2",
      resolution_status: "resolved",
      resolved_path: "assets/app",
    });
  });
});

it.each(["require", "import"] as const)(
  "retains unknown Windows trailing-backslash package main semantics before %s probing",
  (moduleKind) => {
    const files = fileMap([
      file("entry.js", "root"),
      file(
        "node_modules/p/package.json",
        "root",
        JSON.stringify({ main: "lib\\" }),
      ),
      file("node_modules/p/lib", "root"),
    ]);
    expect(
      resolve({
        declaredPath: "p",
        sourcePath: "entry.js",
        context: "module-specifier",
        moduleKind,
        files,
      }),
    ).toMatchObject(unresolvedPath("unavailable"));
  },
);

describe("literal-percent runtime path resolution", () => {
  it.each([
    ["exact-file", "filesystem-expression"],
    ["exact-file", "module-specifier"],
    ["node-entrypoint", "filesystem-expression"],
  ] as const)(
    "preserves literal percent bytes for %s in %s",
    (runtimePathKind, context) => {
      const declaredPath = "./preload%2F%5C%2E.cjs";
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context,
          runtimePathKind,
          files: fileMap([
            file("app/main.cjs", "root"),
            file("app/preload%2F%5C%2E.cjs", "root"),
            file("app/preload/entry.cjs", "root"),
          ]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_context: context,
        resolution_status: "resolved",
        resolved_path: "app/preload%2F%5C%2E.cjs",
        limitations: [],
      });
    },
  );

  it("keeps a file URL's decoded percent bytes literal at runtime lookup", () => {
    const analysis = analyzeJavaScriptStaticSource(`
      import { BrowserWindow } from "electron";
      import { fileURLToPath } from "node:url";
      new BrowserWindow({ webPreferences: {
        preload: fileURLToPath(new URL("./preload%252Fname.cjs", import.meta.url))
      }});
    `);
    const preload = analysis.role_paths.find(({ role }) => role === "preload");
    if (preload === undefined)
      throw new Error("Expected a static preload path");
    expect(analysis.parse_status).toBe("complete");
    expect(preload).toMatchObject({
      path: "./preload%2Fname.cjs",
      resolution_context: "filesystem-expression",
    });
    expect(
      resolve({
        declaredPath: preload.path,
        sourcePath: "app/main.mjs",
        context: preload.resolution_context,
        runtimePathKind: "exact-file",
        files: fileMap([
          file("app/main.mjs", "root"),
          file("app/preload%2Fname.cjs", "root"),
          file("app/preload/name.cjs", "root"),
          file("app/preload%252Fname.cjs", "root"),
        ]),
      }),
    ).toMatchObject({
      declared_path: "./preload%2Fname.cjs",
      resolution_status: "resolved",
      resolved_path: "app/preload%2Fname.cjs",
      limitations: [],
    });
  });

  it.each(["exact-file", "node-entrypoint"] as const)(
    "confines literal-percent filesystem paths for %s",
    (runtimePathKind) => {
      expect(
        resolve({
          declaredPath: "../../outside%2Fname.cjs",
          sourcePath: "app/main.cjs",
          context: "filesystem-expression",
          runtimePathKind,
          files: fileMap([
            file("app/main.cjs", "root"),
            file("outside%2Fname.cjs", "root"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: "rejected",
        resolved_path: null,
        limitations: [
          expect.stringContaining("escapes the canonical artifact root"),
        ],
      });
    },
  );

  it.each(["%2F", "%5C"])(
    "keeps %s rejected in a URL-owned runtime resource",
    (separator) => {
      expect(
        resolve({
          declaredPath: `file:///app/preload${separator}name.cjs`,
          sourcePath: "app/main.cjs",
          context: "module-specifier",
          runtimePathKind: "url-resource",
          files: fileMap([
            file("app/main.cjs", "root"),
            file(`app/preload${separator}name.cjs`, "root"),
            file("app/preload/name.cjs", "root"),
          ]),
        }),
      ).toMatchObject(unresolvedPath("rejected"));
    },
  );
});

describe("application-root Electron loadFile resolution", () => {
  it.each([
    "sub\\index.html",
    ".\\index.html",
    "C:index.html",
    "C:sub\\index.html",
  ])(
    "retains unknown Windows loadFile host semantics for %s",
    (declaredPath) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context: "filesystem-expression",
          runtimePathKind: "application-file",
          applicationRootPath: "app",
          files: fileMap([
            file("app/main.cjs", "root"),
            file("app/sub/index.html", "root"),
            file("app/index.html", "root"),
          ]),
        }),
      ).toMatchObject({
        declared_path: declaredPath,
        resolution_status: "unavailable",
        resolved_path: null,
      });
    },
  );

  it.each([
    ["sub/index.html", "resolved", "app/sub/index.html"],
    ["sub\\index\0.html", "rejected", null],
  ] as const)(
    "keeps loadFile admission controls for %s",
    (declaredPath, status, path) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/main.cjs",
          context: "filesystem-expression",
          runtimePathKind: "application-file",
          applicationRootPath: "app",
          files: fileMap([
            file("app/main.cjs", "root"),
            file("app/sub/index.html", "root"),
          ]),
        }),
      ).toMatchObject({ resolution_status: status, resolved_path: path });
    },
  );

  it("confines a sibling path after applying a nested application root", () => {
    expect(
      resolve({
        declaredPath: "../shared/index.html",
        sourcePath: "app/main.cjs",
        context: "filesystem-expression",
        runtimePathKind: "application-file",
        applicationRootPath: "app",
        files: fileMap([
          file("app/main.cjs", "root"),
          file("shared/index.html", "root"),
        ]),
      }),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "shared/index.html",
    });
  });
  it.each(["", "resources/app.asar"])(
    "resolves loadFile within application root %j instead of the calling script",
    (applicationRootPath) => {
      const prefix =
        applicationRootPath === "" ? "" : `${applicationRootPath}/`;
      const files = fileMap([
        file(`${prefix}sub/main.cjs`, "app"),
        file(`${prefix}dist%2Findex.html`, "app"),
        file(`${prefix}sub/dist%2Findex.html`, "app"),
        file(`${prefix}sub/absent.html`, "app"),
        file(`${prefix}fallback/index.html`, "app"),
        file(`${prefix}foreign.html`, "other-container"),
        file("outside.html", "other-container"),
      ]);
      const loadFile = (declaredPath: string) =>
        resolve({
          declaredPath,
          sourcePath: `${prefix}sub/main.cjs`,
          context: "filesystem-expression",
          runtimePathKind: "application-file",
          applicationRootPath,
          files,
        });
      expect(loadFile("dist%2Findex.html")).toMatchObject({
        runtime_path_base: "application-root",
        resolved_path: `${prefix}dist%2Findex.html`,
        resolution_status: "resolved",
      });
      expect(loadFile("/dist%2Findex.html")).toMatchObject({
        resolved_path: null,
        resolution_status: "unavailable",
      });
      for (const path of ["absent.html", "fallback", "foreign.html"])
        expect(loadFile(path)).toMatchObject({
          resolved_path: null,
          resolution_status: "not-found",
        });
      expect(loadFile("../../../../outside.html")).toMatchObject({
        resolved_path: null,
        resolution_status: "rejected",
      });
    },
  );
});

describe("exact Electron runtime entrypoint resolution", () => {
  const resolveFromMain = (
    declaredPath: string,
    files: ReturnType<typeof fileMap>,
    runtimePathKind: "url-resource" | "exact-file",
  ) =>
    resolve({
      declaredPath,
      sourcePath: "app/main.cjs",
      context: "module-specifier",
      files,
      runtimePathKind,
    });

  it("requires a protocol for Electron URL resources", () => {
    const files = fileMap([
      file("app/main.cjs", "root"),
      file("app/renderer", "root"),
      file("app/renderer.js", "root"),
    ]);
    expect(resolveFromMain("./renderer", files, "url-resource")).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      limitations: [expect.stringContaining("requires a URL protocol")],
    });
    expect(
      resolveFromMain("file:///app/renderer", files, "url-resource"),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/renderer",
    });
  });

  it("checks local paths exactly while preserving bare package lookup", () => {
    const files = fileMap([
      file("app/main.cjs", "root"),
      file("app/worker.js", "root"),
      file("app/worker", "root"),
      file("app/worker#v1.js", "root"),
      file(
        "node_modules/exported/package.json",
        "root",
        '{"exports":{"./parser":"./parser.cjs"}}',
      ),
      file("node_modules/exported/parser.cjs", "root"),
      file("app/fallback/index.js", "root"),
    ]);
    expect(resolveFromMain("./worker.js", files, "exact-file")).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/worker.js",
    });
    expect(
      resolveFromMain("exported/parser", files, "exact-file"),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "node_modules/exported/parser.cjs",
    });
    expect(
      resolveFromMain("./worker#v1.js", files, "exact-file"),
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/worker#v1.js",
    });
    expect(resolveFromMain("./fallback", files, "exact-file")).toMatchObject(
      unresolvedPath("not-found"),
    );
  });

  it("accepts an exact extensionless file but not a directory index", () => {
    const files = fileMap([
      file("app/main.cjs", "root"),
      file("app/preload", "root"),
      file("app/preload.js", "root"),
      file("app/fallback/index.js", "root"),
    ]);
    expect(resolveFromMain("./preload", files, "exact-file")).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "app/preload",
    });
    expect(resolveFromMain("./fallback", files, "exact-file")).toMatchObject(
      unresolvedPath("not-found"),
    );
  });
});

it.each(["#home", "?theme=dark", ""])(
  "does not invent a document base for runtime URL %s",
  (declaredPath) => {
    expect(
      resolve({
        declaredPath,
        sourcePath: "main.cjs",
        context: "url-reference",
        runtimePathKind: "url-resource",
        files: fileMap([file("main.cjs", "root")]),
      }),
    ).toMatchObject({
      declared_path: declaredPath,
      resolution_status: "unavailable",
      resolved_path: null,
    });
  },
);

it("resolves Node runtime entrypoints without substituting emitted TypeScript sources", () => {
  const files = fileMap([
    file("main.ts", "root"),
    file("worker.ts", "root"),
    file("worker.js", "other-container"),
    file("runtime.js", "root"),
    file("directory/index.js", "root"),
  ]);
  for (const [declaredPath, status, path, candidatePath] of [
    ["./worker.js", "unavailable", null, "worker.js"],
    ["./runtime", "resolved", "runtime.js", undefined],
    ["./directory", "resolved", "directory/index.js", undefined],
  ] as const)
    expect(
      resolve({
        declaredPath,
        sourcePath: "main.ts",
        context: "module-specifier",
        files,
        runtimePathKind: "node-entrypoint",
      }),
    ).toMatchObject({
      resolution_status: status,
      resolved_path: path,
      ...(candidatePath === undefined ? {} : { candidate_path: candidatePath }),
    });
});

describe("Node launch package main ownership", () => {
  it.each(["index.js", "index.json", "index.cjs"])(
    "uses the same package index producer for a default launch with %s",
    (fallback) => {
      expect(
        resolve({
          declaredPath: "",
          sourcePath: "app/package.json",
          context: "package-entrypoint",
          runtimePathKind: "node-entrypoint",
          files: fileMap([
            file("app/package.json", "root"),
            file(`app/${fallback}`, "root"),
            file("app.js", "root"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: fallback === "index.cjs" ? "not-found" : "resolved",
        resolved_path: fallback === "index.cjs" ? null : `app/${fallback}`,
      });
    },
  );

  it("keeps unavailable main bytes ahead of a present package index", () => {
    const source = file("app/package.json", "root");
    expect(
      resolve({
        declaredPath: "declared.cjs",
        sourcePath: source.path,
        context: "package-entrypoint",
        runtimePathKind: "node-entrypoint",
        files: fileMap([source, file("app/index.js", "root")]),
        unanalyzedFiles: {
          get: (path) =>
            path === "app/declared.cjs"
              ? {
                  path,
                  container_sha256: source.container_sha256,
                  sha256: null,
                  bytes: null,
                  inventory_artifact_id: null,
                  kind: "javascript",
                  hash_status: "unavailable",
                  limitations: ["main readback unavailable"],
                }
              : undefined,
          coverage: completeInventoryCoverage,
          hasDirectory: () => false,
        },
      }),
    ).toMatchObject({
      resolution_status: "unavailable",
      resolved_path: null,
      candidate_path: "app/declared.cjs",
    });
  });

  it.each([
    ["missing.cjs", "index.js", "app/index.js"],
    ["sub/missing", "index.json", "app/index.json"],
    ["directory", "index.js", "app/index.js"],
    ["declared.cjs", "index.js", "app/declared.cjs"],
    ["missing.cjs", "index.cjs", null],
  ] as const)(
    "uses Node package main lookup for %s with %s",
    (declaredPath, fallback, expected) => {
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/package.json",
          context: "package-entrypoint",
          runtimePathKind: "node-entrypoint",
          files: fileMap([
            file("app/package.json", "root"),
            file(`app/${fallback}`, "root"),
            file("app/declared.cjs", "root"),
            file("app/directory/package.json", "root", '{"main":"nested.cjs"}'),
            file("app/directory/nested.cjs", "root"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: expected === null ? "not-found" : "resolved",
        resolved_path: expected,
      });
    },
  );

  it.each([
    [
      "app/package.json",
      "../resources/CODE.ASAR/window.cjs",
      "resources/CODE.ASAR/window.cjs",
      "package-entrypoint",
    ],
    [
      "resources/APP.ASAR/package.json",
      "../window.cjs",
      "resources/window.cjs",
      "package-entrypoint",
    ],
    [
      "main.cjs",
      "./resources/CODE.ASAR/window.cjs",
      "resources/CODE.ASAR/window.cjs",
      "filesystem-expression",
    ],
  ] as const)(
    "retains archive launch lookup for %s loading %s",
    (sourcePath, declaredPath, target, context) => {
      expect(
        resolve({
          sourcePath,
          declaredPath,
          context,
          runtimePathKind: "node-entrypoint",
          files: fileMap([file(sourcePath, "source"), file(target, "target")]),
        }),
      ).toMatchObject({ resolution_status: "resolved", resolved_path: target });
    },
  );

  it("does not use package fallback for a utility entrypoint or an unproven main container", () => {
    for (const [context, declaredPath, status] of [
      ["filesystem-expression", "./missing.cjs", "not-found"],
      ["package-entrypoint", "declared.cjs", "unavailable"],
      ["package-entrypoint", "../../escape.cjs", "rejected"],
    ] as const)
      expect(
        resolve({
          declaredPath,
          sourcePath: "app/package.json",
          context,
          runtimePathKind: "node-entrypoint",
          files: fileMap([
            file("app/package.json", "source"),
            file("app/index.js", "source"),
            file("app/declared.cjs", "foreign"),
          ]),
        }),
      ).toMatchObject(unresolvedPath(status));
  });
});

it.each(["sub\\main.cjs", ".\\main.cjs", "C:main.cjs"])(
  "retains unknown host semantics for the Windows-relative entrypoint %s",
  (declaredPath) => {
    expect(
      resolve({
        declaredPath,
        sourcePath: "app/package.json",
        context: "filesystem-expression",
        runtimePathKind: "node-entrypoint",
        files: fileMap([
          file("app/package.json", "root"),
          file("app/main.cjs", "root"),
          file("app/sub/main.cjs", "root"),
        ]),
      }),
    ).toMatchObject({
      declared_path: declaredPath,
      resolution_status: "unavailable",
      resolved_path: null,
    });
  },
);

describe("package metadata at archive module boundaries", () => {
  it.each(["APP.ASAR", "app.AsAr"])(
    "preserves archive component bytes while admitting %s runtime crossings",
    (archive) => {
      const directory = `resources/${archive}`;
      const files = fileMap([
        file("main.cjs", "outer"),
        file(`${directory}/main.cjs`, "archive"),
        file(
          `${directory}/pkg/package.json`,
          "archive",
          '{"main":"actual.cjs"}',
        ),
        file(`${directory}/pkg/actual.cjs`, "archive"),
        file(`${directory}/pkg/index.js`, "archive"),
        file("resources/pkg/package.json", "outer", '{"main":"actual.cjs"}'),
        file("resources/pkg/actual.cjs", "outer"),
        file("resources/pkg/index.js", "outer"),
      ]);
      for (const [sourcePath, declaredPath, target] of [
        ["main.cjs", `./${directory}/pkg`, `${directory}/pkg/actual.cjs`],
        [`${directory}/main.cjs`, "../pkg", "resources/pkg/actual.cjs"],
      ] as const)
        expect(
          resolve({
            sourcePath,
            declaredPath,
            context: "module-specifier",
            moduleKind: "require",
            files,
          }),
        ).toMatchObject({
          resolution_status: "resolved",
          resolved_path: target,
        });
    },
  );

  it("does not admit same-archive or similarly named foreign containers", () => {
    for (const directory of ["resources/APP.ASAR", "resources/APP.ASAR-extra"])
      expect(
        resolve({
          sourcePath: `${directory}/main.cjs`,
          declaredPath: "./window.cjs",
          context: "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file(`${directory}/main.cjs`, "source"),
            file(`${directory}/window.cjs`, "foreign"),
          ]),
        }),
      ).toMatchObject(unresolvedPath("unavailable"));
  });
  it.each([
    ["resources/app.asar/main.cjs", "../pkg", "resources/pkg"],
    ["app/main.cjs", "../resources/code.asar/pkg", "resources/code.asar/pkg"],
    [
      "resources/app.asar/main.cjs",
      "fixture",
      "resources/node_modules/fixture",
    ],
  ])(
    "uses the selected package main for %s loading %s",
    (sourcePath, declaredPath, directory) => {
      expect(
        resolve({
          sourcePath,
          declaredPath,
          context: "module-specifier",
          moduleKind: "require",
          files: fileMap([
            file(sourcePath, "source"),
            file(
              `${directory}/package.json`,
              "target",
              '{"main":"actual.cjs"}',
            ),
            file(`${directory}/actual.cjs`, "target"),
            file(`${directory}/index.js`, "target"),
          ]),
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: `${directory}/actual.cjs`,
      });
    },
  );

  it.each(["resources/app.asar/main.cjs", "resources/main.cjs"])(
    "keeps unread metadata blocking a decoy index for %s",
    (sourcePath) => {
      const path = "resources/pkg/package.json";
      const target = file(path, "target", null);
      const files = fileMap([
        file(sourcePath, "source"),
        file("resources/pkg/index.js", "source"),
      ]);
      for (const opaque of [false, true]) {
        expect(
          resolve({
            sourcePath,
            declaredPath: sourcePath.includes(".asar/") ? "../pkg" : "./pkg",
            context: "module-specifier",
            moduleKind: "require",
            files: opaque ? files : fileMap([...files.values(), target]),
            unanalyzedFiles: {
              get: (requested) =>
                opaque && requested === path ? target : undefined,
              coverage: completeInventoryCoverage,
              hasDirectory: () => false,
            },
          }),
        ).toMatchObject(unresolvedPath("unavailable"));
      }
    },
  );
});

it("distinguishes an unobserved bare package from builtins and blocked aliases", () => {
  const files = aliasFiles({
    "package.json": JSON.stringify({
      imports: { "#blocked": null, "#builtin": "node:path" },
    }),
    "main.js": "",
  });
  const resolveName = (declaredPath: string) =>
    resolve({
      declaredPath,
      sourcePath: "main.js",
      context: "module-specifier",
      moduleKind: "require",
      files,
    });
  expect(resolveName("outside-package")).toMatchObject({
    resolution_status: "external",
    unexamined_module_imports: true,
  });
  for (const name of ["node:path", "electron", "#blocked", "#builtin"])
    expect(resolveName(name), name).not.toHaveProperty(
      "unexamined_module_imports",
    );
});

describe("package pattern string capacity", () => {
  const capture = "x".repeat(16_384);
  const stars = "*".repeat(
    Math.floor(constants.MAX_STRING_LENGTH / capture.length) + 1,
  );
  const target = `./${stars}`;

  it.each([
    ["exports", "app", target],
    ["imports", "app", target],
    ["imports", "app", `external-${stars}`],
    ["exports", "app/pkg-\ud800", target],
    ["imports", "app/pkg-\ud800", target],
    ["exports", `app/${stars}/pkg-\ud800`, "./safe.js"],
    ["imports", `app/${stars}/pkg-\ud800`, "./safe.js"],
  ] as const)(
    "retains an unavailable %s edge before expanding a selected target",
    (mapKind, directory, selectedTarget) => {
      const files = aliasFiles({
        [`${directory}/package.json`]: JSON.stringify({
          name: "fixture",
          [mapKind]: {
            [mapKind === "imports" ? "#x/*" : "./x/*"]: [
              selectedTarget,
              "./fallback.js",
            ],
          },
        }),
        [`${directory}/main.js`]: "",
        [`${directory}/fallback.js`]: "",
      });
      const declaredPath = `${mapKind === "imports" ? "#x" : "fixture/x"}/${capture}`;
      const original = String.prototype.replaceAll;
      let oversizedAttempts = 0;
      // Stop the old implementation before it allocates the expanded string.
      const replacement = vi
        .spyOn(String.prototype, "replaceAll")
        .mockImplementation(function (this: string, search, replace) {
          if (search === "*" && typeof replace === "function") {
            const text = String(this);
            const firstStar = text.indexOf("*");
            if (firstStar >= 0) {
              const inserted = replace("*", firstStar, text);
              let count = 0;
              for (const character of text) if (character === "*") count++;
              if (
                text.length - count + count * inserted.length >
                constants.MAX_STRING_LENGTH
              ) {
                oversizedAttempts++;
                throw new Error(
                  "attempted oversized package pattern allocation",
                );
              }
            }
          }
          return Reflect.apply(original, this, [search, replace]) as string;
        });
      try {
        for (const moduleKind of ["import", "require"] as const) {
          const result = resolve({
            declaredPath,
            sourcePath: `${directory}/main.js`,
            context: "module-specifier",
            moduleKind,
            files,
          });
          expect(result).toMatchObject({
            declared_path: declaredPath,
            resolution_status: "unavailable",
            resolved_path: null,
          });
          expect(result.limitations.join(" ")).toContain(
            `maximum string length (${constants.MAX_STRING_LENGTH})`,
          );
          expect(result.limitations.join(" ")).toContain("UTF-16 code units");
          expect(result.limitations.join(" ")).toContain(
            `capture: ${capture.length}`,
          );
          expect(result.limitations.join(" ").length).toBeLessThan(
            directory.length + 500,
          );
        }
        expect(oversizedAttempts).toBe(0);
      } finally {
        replacement.mockRestore();
      }
    },
  );

  it.each(["exports", "imports"] as const)(
    "does not expand rejected or inactive %s array entries",
    (mapKind) => {
      const files = aliasFiles({
        "app/package.json": JSON.stringify({
          name: "fixture",
          [mapKind]: {
            [mapKind === "imports" ? "#x/*" : "./x/*"]: [
              `../${stars}`,
              { browser: target },
              "./safe.js",
            ],
          },
        }),
        "app/main.js": "",
        "app/safe.js": "",
      });
      expect(
        resolve({
          declaredPath: `${mapKind === "imports" ? "#x" : "fixture/x"}/${capture}`,
          sourcePath: "app/main.js",
          context: "module-specifier",
          moduleKind: "import",
          files,
        }),
      ).toMatchObject({
        resolution_status: "resolved",
        resolved_path: "app/safe.js",
      });
    },
  );
});
