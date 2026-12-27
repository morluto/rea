import { describe, expect, it } from "vitest";
import {
  inventorySource,
  javaScriptWorkerSource,
} from "../../../tests/fixtures/javascriptWorkerSource.js";
import { rootArtifactInventoryExample } from "../../contracts/rootArtifactInventoryExample.js";
import { artifactInventoryResultSchema } from "../../domain/artifactGraph.js";
import { resolveArtifactPathByContext } from "./JavaScriptArtifactPathResolution.js";
import { analyzeAndAdoptJavaScriptArtifactFiles } from "./JavaScriptArtifactAnalysis.js";
import { createJavaScriptSemanticGraphProjection } from "./JavaScriptSemanticGraphBuilder.js";
import { buildImmutableJavaScriptArtifactGraphSteps } from "./JavaScriptArtifactGraphBuilder.js";
import { JavaScriptJsonDocuments } from "./JavaScriptJsonDocuments.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { ok } from "../../domain/result.js";
const paths = [
  "renderer/index.html",
  "assets/app.js",
  "renderer/app.js",
  "renderer/a/app.js",
  "renderer/assets/app.js",
  "renderer/100%.js",
  "app.js",
];
const files = new Map(paths.map((path) => [path, inventorySource(path)]));
const jsonDocuments = new JavaScriptJsonDocuments();
const resolve = (declaredPath: string, htmlBaseHref: string) =>
  resolveArtifactPathByContext({
    declaredPath,
    htmlBaseHref,
    sourcePath: "renderer/index.html",
    context: "html-reference",
    files,
    jsonDocuments,
  });
const graphSnapshot = artifactInventoryResultSchema.parse(
  rootArtifactInventoryExample("1".repeat(64), "directory"),
);

describe("HTML base href script order", () => {
  it("resolves a script before the base tag against the document directory", async () => {
    const html =
      '<script src="before.js"></script><base href="./assets/"><script src="after.js"></script>';
    const files = [
      { ...javaScriptWorkerSource("index.html", html), kind: "html" as const },
      javaScriptWorkerSource(
        "before.js",
        'document.documentElement.dataset.before = "root";',
      ),
      javaScriptWorkerSource(
        "assets/after.js",
        'document.documentElement.dataset.after = "assets";',
      ),
    ].map((file) => ({ ...file, inventory_artifact_id: file.path }));
    const fileSet = {
      files,
      unavailable_relevant_files: [],
      containers: [],
      text_bytes_read: files.reduce((total, file) => total + file.bytes, 0),
      invalid_utf8_files: 0,
    };
    const { analysis } = await analyzeAndAdoptJavaScriptArtifactFiles(
      fileSet,
      {
        analyze: async (file) => {
          const text = file.text?.included === true ? file.text.value : "";
          return ok({
            javascript: analyzeJavaScriptStaticSource(text),
            module: null,
            projection: null,
          });
        },
      },
      createJavaScriptSemanticGraphProjection(),
      async () => {},
    );
    expect(
      analysis.html_scripts.map(({ script_path, base_href }) => [
        script_path,
        base_href,
      ]),
    ).toEqual([
      ["before.js", null],
      ["after.js", "./assets/"],
    ]);
    const steps = buildImmutableJavaScriptArtifactGraphSteps(
      graphSnapshot,
      fileSet,
      analysis,
    );
    const { graph } = completeSteps(steps);
    const loads = graph.edges.filter((edge) => edge.relation === "loads");
    expect(loads).toHaveLength(2);
    expect(loads.map((edge) => edge.properties)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          script_path: "before.js",
          base_href: null,
          resolved_path: "before.js",
          resolution_status: "resolved",
        }),
        expect.objectContaining({
          script_path: "after.js",
          base_href: "./assets/",
          resolved_path: "assets/after.js",
          resolution_status: "resolved",
        }),
      ]),
    );
  });
});

describe("HTML base href URL components", () => {
  it.each(["?base=1", "#base-fragment"])(
    "keeps the document pathname for suffix-only base href %s",
    (base) => {
      expect(resolve("app.js", base)).toMatchObject({
        resolved_path: "renderer/app.js",
        resolution_status: "resolved",
      });

      const emptyPathReference = "?script=1#fragment";
      expect(resolve(emptyPathReference, base)).toMatchObject({
        declared_path: emptyPathReference,
        resolved_path: "renderer/index.html",
        resolution_status: "resolved",
      });
    },
  );

  it.each([
    "/assets/?cache=/wrong/#/also-wrong/",
    "/assets/index.html?cache=/wrong/",
  ])("ignores query and fragment path-looking characters in %s", (base) => {
    expect(resolve("app.js", base)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "assets/app.js",
    });
  });
  it.each(["https://external.test/", "//external.test/"])(
    "keeps root-relative references external when their base is %s",
    (base) => {
      expect(resolve("/assets/app.js", base)).toMatchObject({
        resolution_status: "external",
        resolved_path: null,
      });
    },
  );
});
describe("HTML base href dot segments", () => {
  it.each([
    [".", "renderer/app.js"],
    ["a/.", "renderer/a/app.js"],
    ["a/..", "renderer/app.js"],
    ["..", "app.js"],
  ])("resolves %s against the document directory", (base, expected) => {
    expect(resolve("app.js", base)).toMatchObject({
      resolution_status: "resolved",
      resolved_path: expected,
    });
  });
  it.each([
    ["app.js/.", "/assets/", "assets/app.js"],
    ["?cache=1", "/assets/app.js/", "assets/app.js"],
  ])(
    "keeps directory-form HTML reference %s with base %s distinct from %s",
    (declared, base, directory) => {
      expect(resolve(declared, base)).toMatchObject({
        declared_path: declared,
        resolution_status: "not-found",
        resolved_path: null,
        limitations: [
          `The HTML reference resolves to directory ${directory}, not an exact selected application file.`,
        ],
      });
    },
  );
});
describe("HTML base href empty segments", () => {
  it("lets the script reference remove an empty segment from the base", () => {
    expect(resolve("../app.js", "./assets//")).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "renderer/assets/app.js",
    });
  });
  it("keeps an above-root base escape when the reference also climbs", () => {
    expect(resolve("../app.js", "../../")).toMatchObject({
      resolution_status: "rejected",
      limitations: [expect.stringMatching(/escapes.*artifact root/iu)],
    });
  });
});
describe("HTML base href path syntax", () => {
  it.each(["/a/%2e%2e/", "/a\\b/", "a\0b"])(
    "rejects base href %j with the same admission rules a declared path gets",
    (base) => {
      const outcome = resolve("app.js", base);
      expect(outcome.resolution_status).toBe("rejected");
      expect(outcome.limitations[0]).toContain(
        "not admitted for canonical artifact paths",
      );
    },
  );
  it("still confines a base href that escapes the artifact root", () => {
    expect(resolve("app.js", "/a/../../secret/")).toMatchObject({
      resolution_status: "rejected",
      limitations: [expect.stringMatching(/escapes.*artifact root/iu)],
    });
  });
  it("reports an external base href as external rather than malformed", () => {
    expect(resolve("app.js", "https://external.test/%2e%2e/")).toMatchObject({
      resolution_status: "external",
      resolved_path: null,
    });
  });
});
describe("HTML reference URL text", () => {
  it.each([
    ["100%.js", "", "renderer/100%.js"],
    ["%61pp.js", "/assets/", "assets/app.js"],
    [" \napp.\njs\t ", "/assets/", "assets/app.js"],
    ["app.js", "%61/", "renderer/a/app.js"],
    ["app.js", " /%61ssets/ ", "assets/app.js"],
    ["/%61ssets/app.js", "", "assets/app.js"],
  ])("resolves %j against base %j", (declared, base, expected) => {
    expect(resolve(declared, base)).toMatchObject({
      declared_path: declared,
      resolution_status: "resolved",
      resolved_path: expected,
    });
  });
  it.each([
    ["%00app.js", ""],
    ["%ff.js", ""],
    ["a%2fapp.js", ""],
    ["%2\ne%2\te/app.js", ""],
    ["app.js", "a%2\nf/"],
    ["app.js", "/a%00/"],
  ])("rejects unsafe URL text %j with base %j", (declared, base) => {
    expect(resolve(declared, base)).toMatchObject({
      resolution_status: "rejected",
      resolved_path: null,
    });
  });
  it.each([" https://external.test/app.js", "\t//external.test/app.js"])(
    "reports %j as external after removing URL whitespace",
    (declared) => {
      expect(resolve(declared, "")).toMatchObject({
        resolution_status: "external",
      });
    },
  );
});
