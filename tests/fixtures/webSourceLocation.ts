import { createHash } from "node:crypto";
import type {
  WebSourceLocationArtifacts,
  WebSourceMapPort,
} from "../../src/ports/WebSourceLocationPorts.js";
import { webModuleArtifactsFixture } from "./webModuleTrace.js";
import { traceSourceMap } from "../../src/javascript/sourceMaps/TraceSourceMap.js";
import { ok } from "../../src/domain/result.js";

export const webSourceMapDecoderFixture: WebSourceMapPort = {
  trace: (input) =>
    Promise.resolve(ok(traceSourceMap(input.text, input.url, input.position))),
};

export const webSourceLocationFixture = (
  text = JSON.stringify({
    version: 3,
    sources: ["original.ts"],
    sourcesContent: ["original"],
    names: [],
    mappings: "AAAA",
  }),
): WebSourceLocationArtifacts => {
  const { importMap: _importMap, ...script } =
    webModuleArtifactsFixture("generated");
  return {
    ...script,
    sourceMap: {
      file: {
        path: "/analysis/app.js.map",
        sha256: createHash("sha256").update(text).digest("hex"),
        bytes: Buffer.byteLength(text),
      },
      url: "https://app.test/app.js.map?v=1#context",
      text,
    },
  };
};

export const webSourceLocationArgs = {
  manifest_path: "/analysis/manifest.json",
  script_index: 0,
  source_map: {
    path: "/analysis/app.js.map",
    url: "https://app.test/app.js.map?v=1#context",
  },
  generated_position: { line: 1, column: 0 },
};
