import { expect, it } from "vitest";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import type { PythonPyc } from "../../domain/python/pythonPyc.js";
import { ok } from "../../domain/result.js";
import type { PythonPycPort } from "../../ports/python/PythonPycPort.js";
import { PythonPycService } from "./PythonPycService.js";

const identity = {
  id: "fixture-python-pyc",
  name: "Source-owned pyc reader seam",
  version: "1",
};

const serviceWithInspect = (inspect: PythonPycPort["inspect"]) =>
  new PythonPycService({ close: async () => {}, identity, inspect });

const report: PythonPyc = {
  artifact: {
    path: "/artifacts/sample.pyc",
    sha256: "a".repeat(64),
    bytes: 64,
  },
  header: {
    magic: 3531,
    python_version: "3.12",
    code_layout: "py311",
    flags: 0,
    hash_based: false,
    check_source: false,
    source_hash_hex: null,
    source_mtime: 1,
    source_size: 10,
  },
  code_objects: [
    {
      name: "<module>",
      qualname: "<module>",
      filename: "sample.py",
      firstlineno: 1,
      argcount: 0,
      posonlyargcount: 0,
      kwonlyargcount: 0,
      nlocals: null,
      stacksize: 1,
      flags: 0,
      names: [],
      varnames: null,
      freevars: null,
      cellvars: null,
      localsplusnames: [],
      localspluskinds_hex: "",
      bytecode: { bytes: 2, sha256: "b".repeat(64) },
      consts: [{ kind: "none" }],
      nested_code: [],
    },
  ],
  coverage: {
    status: "complete",
    objects: 4,
    code_objects: 1,
    marshal_bytes: 48,
    trailing_bytes: 0,
    marshal_depth: 1,
  },
  limitations: [
    "Bytecode is retained as length and SHA-256 only; this workflow does not decompile, disassemble, or recover source.",
  ],
};

it.each([
  [
    "artifact identity",
    { ...report, artifact: { ...report.artifact, path: "/different.pyc" } },
  ],
  ["header facts", { ...report, header: { ...report.header, flags: 1 } }],
] as const)(
  "preserves a provider %s failure instead of relabeling it as a late abort",
  async (_name, badReport) => {
    const controller = new AbortController();
    const service = serviceWithInspect(async () => {
      controller.abort(new Error("later caller stop"));
      return ok(badReport);
    });
    const result = await service.inspect(
      { path: report.artifact.path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected output failure");
    expect(result.error).toBeInstanceOf(AnalysisOutputError);
    expect(result.error.partialObservation).toBeUndefined();
  },
);
