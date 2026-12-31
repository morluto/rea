import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { waitFor } from "../../support/testWait.js";
import { RADARE2_ANALYSIS_OPERATIONS } from "../../../src/radare2/Radare2AnalysisProviderMetadata.js";
import { nativeFunctionAnnotationsSchema } from "../../../src/domain/native/nativeFunctionAnnotations.js";
import { nativeLoadImageSchema } from "../../../src/domain/native/nativeLoadImage.js";
import { instructionSearchResultSchema } from "../../../src/domain/native/nativeInstructionSearch.js";
import { Radare2AnalysisProvider } from "../../../src/radare2/Radare2AnalysisProvider.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";

const targetDirectory = mkdtempSync(join(tmpdir(), "rea-r2-provider-"));
const targetPath = join(targetDirectory, "fixture");
const targetBytes = "rea fixture bytes\n";
writeFileSync(targetPath, targetBytes);
process.on("exit", () =>
  rmSync(targetDirectory, { recursive: true, force: true }),
);

const target: BinaryTarget = {
  path: targetPath,
  sha256: createHash("sha256").update(targetBytes).digest("hex"),
  kind: "executable",
  format: "elf",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
};

const IMPLEMENTED = new Set([
  "list_documents",
  "list_procedures",
  "list_names",
  "list_strings",
  "list_segments",
  "read_bytes",
  "address_name",
  "address_to_file_offset",
  "read_binary_inventory_summary",
  "procedure_address",
  "procedure_callers",
  "procedure_callees",
  "procedure_assembly",
  "procedure_pseudo_code",
  "procedure_info",
  "read_function_instructions",
  "xrefs",
  "search_procedures",
  "search_strings",
  "resolve_containing_procedure",
  "inspect_native_load_image",
  "analyze_function",
  "set_address_name",
  "set_addresses_names",
  "annotate_native_function",
  "search_bytes",
  "inspect_native_instruction",
  "search_instructions",
  "inspect_native_data_type",
  "define_native_data_types",
]);

const fakeProviderScript = (
  respond: string,
  prelude = "",
): string => `#!/usr/bin/env node
// The prelude runs before the version branch, so a fixture can record
// every launch attempt — a version probe included — from one place.
${prelude}
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
  process.exit(0);
}
process.stdout.write("\\0");
const state = {};
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try { command = JSON.parse(line).cmd ?? ""; } catch { continue; }
    (globalThis.__reaLog ?? (() => {}))(command);
    let res = "";
    let error = false;
    ${respond}
    process.stdout.write(JSON.stringify({ res, error, value: 0, code: 0 }) + "\\0");
  }
});
`;

const defaultRespond = `if (command === "aaa") res = "";
    else if (command === "aflj") res = JSON.stringify([{ name: "main", addr: 4096, size: 64 }]);
    else if (command === "isj") res = JSON.stringify([{ name: "main", vaddr: 4096, type: "FUNC", bind: "GLOBAL" }]);
    else if (command === "izzj") res = JSON.stringify([{ string: "hello", vaddr: 8192, length: 5, type: "ascii" }]);
    else if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 4096, perm: "-r-x" }]);
    else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 12287, name: "fmap.LOAD0" }]);
    else if (command.startsWith("pxj")) res = JSON.stringify([1, 2, 255]);
    else if (command.startsWith("afij")) res = JSON.stringify([{ name: "main", addr: 4096, nbbs: 2, size: 64, signature: "int main(void)" }]);
    else if (command.startsWith("pdfj")) res = JSON.stringify({ name: "main", size: 64, addr: 4096, ops: [{ disasm: "ret", offset: 4096 }] });
    else if (command.startsWith("pdf ")) res = "main:\\n  ret\\n";
    else if (command.startsWith("pdc ")) res = "int main(void) { return 0; }";
    else if (command.startsWith("axtj")) res = JSON.stringify([{ from: 8192, type: "CALL" }]);
    else if (command.startsWith("axffj")) res = JSON.stringify([{ type: "CALL", at: 8196, ref: 12288, name: "helper" }]);
    else if (command === "iSj") res = JSON.stringify([{ name: ".text", vaddr: 4096, vsize: 4096, paddr: 1024 }]);
    else if (command === "iej") res = JSON.stringify([{ vaddr: 4096, type: "program" }]);
    else if (command.startsWith("/xj")) res = JSON.stringify([{ addr: 4096, type: "hexpair", data: "68656c6c6f" }]);
    else if (command.startsWith("aoj")) res = JSON.stringify([{ size: 4, bytes: "d50323bf", mnemonic: "pacibsp", disasm: "pacibsp" }]);
    else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: [{ addr: 4096, size: 4, opstr: "mov x0, x1", type: "mov" }] });
    else if (command.startsWith("p8 ")) res = "d50323bf";
    else if (command.startsWith("tk ")) res = command === "tk session" ? "struct\\n" : "";
    else if (command.startsWith("tsj")) res = JSON.stringify({ name: "session", format: "d[32]z id name", fields: [{ name: "id", type: "int", offset: 0, size: 4 }, { name: "name", type: "char", offset: 4, size: 32, array_size: 32 }] });
    else if (command.startsWith("tss")) res = "36";
    else if (command.startsWith("ttj")) res = JSON.stringify({ myint: "int" });
    else if (command.startsWith("te ")) res = "RED = 0x0\\nGREEN = 0x1";
    else if (command.startsWith("to ")) res = "";
    else if (command.startsWith("CCu base64:")) { state.comment = Buffer.from(command.slice("CCu base64:".length).split(" ")[0], "base64").toString("utf8"); res = ""; }
    else if (command.startsWith("CC.")) res = state.comment ?? "";
    else if (command.startsWith("f ") || command.startsWith("afn ") || command.startsWith("afs ")) res = "";`;

const fakeProvider = fakeProviderScript(defaultRespond);

const startFakeClient = async (
  respond: string,
  prelude = "",
  environment: Readonly<Record<string, string>> = {},
) => {
  const directory = await createTestTempDirectory("rea-r2-provider-");
  const script = join(directory, "fake-radare2");
  await writeFile(script, fakeProviderScript(respond, prelude));
  await chmod(script, 0o755);
  const provider = new Radare2AnalysisProvider({
    REA_R2_COMMAND: script,
    PATH: process.env.PATH ?? "",
    ...environment,
  });
  const client = provider.createClient(target);
  onTestFinished(async () => {
    await client.close();
  });
  return client;
};

const startLoggedFakeClient = async (
  respond: string,
  prelude = "",
  environment: Readonly<Record<string, string>> = {},
) => {
  const directory = await createTestTempDirectory("rea-r2-provider-log-");
  const log = join(directory, "commands.log");
  const script = join(directory, "fake-radare2");
  await writeFile(
    script,
    fakeProviderScript(
      respond,
      `globalThis.__reaLog = (line) => require("node:fs").appendFileSync(${JSON.stringify(log)}, line + "\\n");\n${prelude}`,
    ),
  );
  await chmod(script, 0o755);
  const provider = new Radare2AnalysisProvider({
    REA_R2_COMMAND: script,
    PATH: process.env.PATH ?? "",
    ...environment,
  });
  const client = provider.createClient(target);
  onTestFinished(async () => {
    await client.close();
  });
  return {
    client,
    commands: async () =>
      (await readFile(log, "utf8"))
        .split("\n")
        .filter((line) => line.length > 0),
  };
};

describe("Radare2AnalysisProvider", () => {
  it("names the radare2 provider", () => {
    const provider = new Radare2AnalysisProvider({});
    expect(provider.identity()).toEqual({
      id: "radare2",
      name: "Radare2",
      version: null,
    });
  });

  it.skipIf(process.platform === "win32")(
    "advertises the complete 32-operation surface truthfully",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-provider-");
      const script = join(directory, "fake-radare2");
      await writeFile(script, fakeProvider);
      await chmod(script, 0o755);
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if ((await provider.inspectAvailability()).status === "available")
          break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const capabilities = provider.capabilities();
      expect(capabilities).toHaveLength(32);
      expect(new Set(capabilities.map(({ operation }) => operation))).toEqual(
        new Set(RADARE2_ANALYSIS_OPERATIONS),
      );
      for (const capability of capabilities) {
        expect(capability.provider.id).toBe("radare2");
        if (IMPLEMENTED.has(capability.operation)) {
          expect(capability.available).toBe(true);
          expect(capability.reason).toBeNull();
        } else {
          expect(capability.available).toBe(false);
          expect(capability.reason).toContain("does not implement");
        }
      }
      expect(
        capabilities.find(
          ({ operation }) => operation === "annotate_native_function",
        ),
      ).toMatchObject({ effects: { mayWriteFilesystem: true } });
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses an unsupported or unrecognized version instead of probing forever",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-provider-");
      const old = join(directory, "old-radare2");
      await writeFile(
        old,
        fakeProviderScript(
          defaultRespond,
          `if (process.argv.includes("-version")) { process.stdout.write("radare2 5.9.8 +0\\n"); process.exit(0); }`,
        ),
      );
      await chmod(old, 0o755);
      const oldProvider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: old,
        PATH: process.env.PATH ?? "",
      });
      const oldRefused = await oldProvider.resolveAnalysisProfile(target);
      expect(oldRefused.ok).toBe(false);
      if (!oldRefused.ok) {
        expect(oldRefused.error._tag).toBe(
          "AnalysisCapabilityUnavailableError",
        );
        expect(oldRefused.error.message).toContain("upgrade to 6.1.0");
      }

      const strange = join(directory, "strange-radare2");
      await writeFile(
        strange,
        fakeProviderScript(
          defaultRespond,
          `if (process.argv.includes("-version")) { process.stdout.write("not a radare2 banner\\n"); process.exit(0); }`,
        ),
      );
      await chmod(strange, 0o755);
      const strangeProvider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: strange,
        PATH: process.env.PATH ?? "",
      });
      const strangeRefused =
        await strangeProvider.resolveAnalysisProfile(target);
      expect(strangeRefused.ok).toBe(false);
      if (!strangeRefused.ok) {
        expect(strangeRefused.error._tag).toBe(
          "AnalysisCapabilityUnavailableError",
        );
        expect(strangeRefused.error.message).toContain("not a recognized");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads inventory through a live radare2 session",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-provider-");
      const script = join(directory, "fake-radare2");
      await writeFile(
        script,
        fakeProviderScript(`
          ${defaultRespond}
          if (command.startsWith("afn ")) {
            state.name = command.slice(4).split(" ")[0];
            res = "";
          } else if (command.startsWith("afij")) {
            const selector = command.slice(4).trim();
            const at = selector.startsWith("@ ") ? selector.slice(2) : selector;
            // After the renames only the address still resolves; the stale
            // name answers with its own record, so a mixed-up selector fails
            // the assertions that read the renamed function back.
            res = JSON.stringify([
              {
                name: at === "0x1000" ? (state.name ?? "main") : "main",
                addr: 4096,
                nbbs: 2,
                size: 64,
                signature: "int main(void)",
              },
            ]);
          }
          if (command.startsWith("to ")) state.loaded = true;
          if (command === "tk session2") res = state.loaded ? "struct\\n" : "";
          if (command.startsWith("tsj session2"))
            res = JSON.stringify({
              name: "session2",
              format: "d[32]z id name",
              fields: [
                { name: "id", type: "int", offset: 0, size: 4 },
                { name: "name", type: "char", offset: 4, size: 32, array_size: 32 },
              ],
            });
        `),
      );
      await chmod(script, 0o755);
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });
      const client = provider.createClient(target);
      onTestFinished(async () => {
        await client.close();
      });

      const procedures = await client.execute("list_procedures", {});
      expect(procedures.ok).toBe(true);
      if (procedures.ok)
        expect(procedures.value.result).toEqual([
          {
            address: "0x1000",
            value: "main",
            procedure: { external: false, thunk: false, thunk_target: null },
          },
        ]);

      const bytes = await client.execute("read_bytes", {
        address: "0x1000",
        length: 3,
      });
      expect(bytes.ok).toBe(true);
      if (bytes.ok)
        expect(bytes.value.result).toEqual({
          address: "0x1000",
          requested_bytes: 3,
          returned_bytes: 3,
          bytes_hex: "0102ff",
          complete: true,
        });

      const segments = await client.execute("list_segments", {});
      expect(segments.ok).toBe(true);
      if (segments.ok)
        expect(segments.value.result).toMatchObject([
          {
            name: "LOAD0",
            start: "0x1000",
            end: "0x2000",
            readable: true,
            writable: false,
            executable: true,
            provenance: "radare2-segment",
          },
        ]);

      const info = await client.execute("procedure_info", {
        procedure: "main",
      });
      expect(info.ok).toBe(true);
      if (info.ok)
        expect(info.value.result).toMatchObject({
          name: "main",
          entrypoint: "0x1000",
          basicblock_count: 2,
          length: 64,
          signature: "int main(void)",
        });

      const assembly = await client.execute("procedure_assembly", {
        procedure: "main",
      });
      expect(assembly.ok).toBe(true);
      if (assembly.ok) expect(assembly.value.result).toBe("main:\n  ret\n");

      const xrefs = await client.execute("xrefs", { address: "0x1000" });
      expect(xrefs.ok).toBe(true);
      if (xrefs.ok) expect(xrefs.value.result).toEqual(["0x2000"]);

      const searched = await client.execute("search_procedures", {
        pattern: "ma",
        mode: "literal",
      });
      expect(searched.ok).toBe(true);
      if (searched.ok)
        expect(searched.value.result).toMatchObject([
          { address: "0x1000", value: "main" },
        ]);

      const strings = await client.execute("search_strings", {
        pattern: "hell",
        mode: "literal",
      });
      expect(strings.ok).toBe(true);
      if (strings.ok)
        expect(strings.value.result).toMatchObject([{ value: "hello" }]);

      const containing = await client.execute("resolve_containing_procedure", {
        address: "0x1000",
      });
      expect(containing.ok).toBe(true);
      if (containing.ok)
        expect(containing.value.result).toMatchObject({
          query_address: "0x1000",
          found: true,
          procedure: { address: "0x1000", name: "main" },
        });

      const loadImage = await client.execute("inspect_native_load_image", {});
      expect(loadImage.ok).toBe(true);
      if (loadImage.ok) {
        expect(
          nativeLoadImageSchema.safeParse(loadImage.value.result).success,
        ).toBe(true);
        expect(loadImage.value.result).toMatchObject({
          status: "unsupported",
          observations: {
            image_base: "0x0",
            executable_format: "elf",
            mappings: [{ block: "LOAD0", start: "0x1000" }],
            entry_points: ["0x1000"],
          },
        });
      }

      const searchedBytes = await client.execute("search_bytes", {
        pattern: "68656c6c6f",
      });
      expect(searchedBytes.ok).toBe(true);
      if (searchedBytes.ok)
        expect(searchedBytes.value.result).toMatchObject({
          matches: [{ address: "0x1000", segment: "LOAD0" }],
          complete: true,
          next_cursor: null,
        });

      const instruction = await client.execute("inspect_native_instruction", {
        address: "0x1000",
      });
      expect(instruction.ok).toBe(true);
      if (instruction.ok)
        expect(instruction.value.result).toMatchObject({
          address: "0x1000",
          status: "decoded",
          mnemonic: "pacibsp",
          bytes: "d50323bf",
        });

      const callTargets = await client.execute("resolve_native_call_targets", {
        address: "0x1000",
      });
      expect(callTargets.ok).toBe(true);
      if (callTargets.ok)
        expect(callTargets.value.result).toMatchObject({
          call_site: "0x1000",
          status: "unavailable",
          targets: [],
        });

      const references = await client.execute("procedure_references", {
        procedure: "main",
        direction: "incoming",
      });
      expect(references.ok).toBe(true);
      if (references.ok)
        expect(references.value.result).toMatchObject({
          procedure: { address: "0x1000", name: "main" },
          direction: "incoming",
          reference_kinds_available: false,
          references: [],
        });

      const searchedInstructions = await client.execute("search_instructions", {
        mnemonic: "mov",
      });
      expect(searchedInstructions.ok).toBe(true);
      if (searchedInstructions.ok)
        expect(searchedInstructions.value.result).toMatchObject({
          matches: [
            {
              address: "0x1000",
              mnemonic: "mov",
              operands: ["x0, x1"],
              bytes: "d50323bf",
            },
          ],
          complete: true,
          next_cursor: null,
        });

      const inspectedType = await client.execute("inspect_native_data_type", {
        type: "session",
      });
      expect(inspectedType.ok).toBe(true);
      if (inspectedType.ok)
        expect(inspectedType.value.result).toMatchObject({
          status: "available",
          kind: "struct",
          name: "session",
          size_bytes: 36,
          total_fields: 2,
        });

      const definedTypes = await client.execute("define_native_data_types", {
        declarations: "struct session2 { int id; char name[32]; };",
      });
      expect(definedTypes.ok).toBe(true);
      if (definedTypes.ok)
        expect(definedTypes.value.result).toMatchObject({
          types: [
            {
              id: "session2",
              name: "session2",
              kind: "struct",
              size_bytes: 36,
              status: "defined",
            },
          ],
        });

      const renamed = await client.execute("set_address_name", {
        address: "0x1000",
        name: "renamed",
      });
      expect(renamed.ok).toBe(true);
      if (renamed.ok) expect(renamed.value.result).toBe(true);

      const renamedMany = await client.execute("set_addresses_names", {
        names: { renamed: "0x1000" },
      });
      expect(renamedMany.ok).toBe(true);
      if (renamedMany.ok)
        expect(renamedMany.value.result).toEqual({ renamed: true });

      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        name: "renamed",
      });
      expect(annotated.ok).toBe(true);
      if (annotated.ok)
        expect(annotated.value.result).toMatchObject({
          annotations: {
            address: "0x1000",
            name: "renamed",
            signature: "int main(void)",
            signature_source: "analysis",
          },
          dossier: {
            procedure: { address: "0x1000" },
            pseudocode: "int main(void) { return 0; }",
          },
          effects: { scope: "session-analysis-database" },
        });

      const dossier = await client.execute("analyze_function", {
        procedure: "0x1000",
      });
      expect(dossier.ok).toBe(true);
      if (dossier.ok)
        expect(dossier.value.result).toMatchObject({
          procedure: { address: "0x1000", name: "renamed" },
          assembly: ["ret"],
        });

      const instructions = await client.execute("read_function_instructions", {
        procedure: "0x1000",
      });
      expect(instructions.ok).toBe(true);
      if (instructions.ok)
        expect(instructions.value.result).toMatchObject({
          instructions: ["ret"],
          procedure: { address: "0x1000", name: "renamed" },
        });

      expect(await client.close()).toEqual({
        ok: true,
        value: {
          session_edits: {
            status: "discarded",
            scope: "session-analysis-database",
            edits: ["type", "annotation"],
          },
        },
      });
      expect(await client.close()).toEqual({ ok: true, value: null });
      expect(client.unsavedCloseReport?.()).toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes comment text as base64 so an @ lands verbatim and is read back",
    async () => {
      const { client, commands } = await startLoggedFakeClient(defaultRespond);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "owner: dev@example.org",
      });
      expect(annotated.ok).toBe(true);
      if (annotated.ok) {
        expect(
          nativeFunctionAnnotationsSchema.safeParse(annotated.value.result)
            .success,
        ).toBe(true);
        expect(annotated.value.result).toMatchObject({
          annotations: { address: "0x1000", comment: "owner: dev@example.org" },
        });
      }
      const inlined = await client.execute("annotate_native_function", {
        procedure: "main",
        inline_comment: "inline a@b",
      });
      expect(inlined.ok).toBe(true);
      const sent = await commands();
      expect(
        sent
          .filter((command) => command.startsWith("CCu base64:"))
          .map((command) =>
            Buffer.from(
              command.slice("CCu base64:".length).split(" @ ")[0]!,
              "base64",
            ).toString("utf8"),
          ),
      ).toEqual(["owner: dev@example.org", "inline a@b"]);
      expect(sent.some((command) => /example\.org|a@b/u.test(command))).toBe(
        false,
      );
      expect(
        sent.filter((command) => command.startsWith("CC. @ ")).length,
      ).toBe(4);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a comment that radare2 did not store verbatim",
    async () => {
      const client = await startFakeClient(`
      ${defaultRespond}
      if (command.startsWith("CC.")) res = "a different comment";
    `);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "kept",
      });
      expect(annotated.ok).toBe(false);
      if (annotated.ok) return;
      expect(annotated.error._tag).toBe("AnalysisOutputError");
      expect(annotated.error.message).toContain(
        "The comment write did not round-trip",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads a comment back with its whitespace, dropping only the record terminator",
    async () => {
      const stripped = await startFakeClient(`
        ${defaultRespond}
        if (command.startsWith("CC.")) res = (state.comment ?? "").replace(/ $/, "");
      `);
      const lost = await stripped.execute("annotate_native_function", {
        procedure: "main",
        comment: " note ",
      });
      expect(lost.ok).toBe(false);
      if (!lost.ok)
        expect(lost.error.message).toContain(
          'radare2 holds " note" at 0x1000 instead',
        );

      const kept = await startFakeClient(`
        ${defaultRespond}
        if (command.startsWith("CC.")) res = (state.comment ?? "") + "\\n";
      `);
      const annotated = await kept.execute("annotate_native_function", {
        procedure: "main",
        comment: " note ",
      });
      expect(annotated.ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports the flags a failed batch write verified before it",
    async () => {
      const client = await startFakeClient(`
      if (command === "f first @ 0x1000") res = "";
      else if (command === "f second @ 0x2000") { res = ""; error = true; }
      ${defaultRespond}
    `);
      const written = await client.execute("set_addresses_names", {
        names: { first: "0x1000", second: "0x2000" },
      });
      expect(written.ok).toBe(false);
      if (written.ok) return;
      expect(written.error.message).toContain(
        "The flag write for second failed",
      );
      expect(written.error.message).toContain(
        "Flags applied before this failure remain in the session: first.",
      );
      expect(written.error.diagnostics).toMatchObject({
        applied_flags: ["first"],
        applied_flags_session: "retained",
      });
      expect((await client.execute("list_segments", {})).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "says verified flags are gone when the failed write retired the session",
    async () => {
      const client = await startFakeClient(`
      if (command === "f first @ 0x1000") res = "";
      else if (command === "f second @ 0x2000") process.exit(1);
      ${defaultRespond}
    `);
      const written = await client.execute("set_addresses_names", {
        names: { first: "0x1000", second: "0x2000" },
      });
      expect(written.ok).toBe(false);
      if (written.ok) return;
      expect(written.error.diagnostics).toMatchObject({
        applied_flags: ["first"],
        applied_flags_session: "retired",
      });
      const reported = await client.execute("list_segments", {});
      expect(reported.ok).toBe(false);
      if (!reported.ok)
        expect(reported.error.message).toContain("unsaved edits");
      expect((await client.execute("list_segments", {})).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "stores a flag named __proto__ as an own property",
    async () => {
      const client = await startFakeClient(defaultRespond);
      const written = await client.execute("set_addresses_names", {
        names: { ["__proto__"]: "0x1000" },
      });
      expect(written.ok).toBe(true);
      if (!written.ok) return;
      expect(
        Object.prototype.hasOwnProperty.call(written.value.result, "__proto__"),
      ).toBe(true);
      expect(JSON.parse(JSON.stringify(written.value.result))).toEqual(
        JSON.parse('{ "__proto__": true }'),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "renames a function entry in a batch and keeps the data-address flag",
    async () => {
      const { client, commands } = await startLoggedFakeClient(defaultRespond);
      const written = await client.execute("set_addresses_names", {
        names: { entry_name: "0x1000", data_name: "0x3000" },
      });
      expect(written.ok).toBe(true);
      if (!written.ok) throw written.error;
      expect(written.value.result).toEqual({
        entry_name: true,
        data_name: true,
      });
      const log = await commands();
      expect(log).toContain("afn entry_name @ 0x1000");
      expect(log).toContain("f data_name @ 0x3000");
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a data label it wrote when the address already carries a flag",
    async () => {
      const client = await startFakeClient(
        `
        if (state.flags === undefined)
          state.flags = [{ name: "sym.pre", addr: 8192 }];
        if (command === "fj") res = JSON.stringify(state.flags);
        else if (command.startsWith("f ")) {
          const written = command.slice(2).split(" @ ");
          state.flags = [
            ...(state.flags ?? []),
            { name: written[0], addr: Number.parseInt(written[1], 16) },
          ];
          res = "";
        }
        ${defaultRespond}
      `,
      );
      const named = await client.execute("set_address_name", {
        address: "0x2000",
        name: "mine1",
      });
      expect(named.ok).toBe(true);
      const label = await client.execute("address_name", {
        address: "0x2000",
      });
      expect(label.ok).toBe(true);
      if (!label.ok) throw label.error;
      expect(label.value.result).toBe("mine1");
    },
  );

  it.skipIf(process.platform === "win32")(
    "analyses before looking a procedure up for its references",
    async () => {
      const client = await startFakeClient(`
      if (command === "aaa") { res = ""; error = true; }
      ${defaultRespond}
    `);
      const references = await client.execute("procedure_references", {
        procedure: "main",
      });
      expect(references.ok).toBe(false);
      if (references.ok) return;
      expect(references.error.message).toContain("aaa analysis failed");
    },
  );

  it.skipIf(process.platform === "win32")(
    "returns the failure that stopped a type-header load and consults no replacement session",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
       if (command.startsWith("to ")) process.exit(1);
       ${defaultRespond}
        if (command === "tk packet") res = state.loaded ? "struct\\n" : "";
        if (command.startsWith("tsj packet"))
          res = JSON.stringify({ name: "packet", fields: [] });
     `);
      const defined = await client.execute("define_native_data_types", {
        declarations: "struct packet { int len; };",
      });
      expect(defined.ok).toBe(false);
      if (defined.ok) return;
      expect(defined.error._tag).toBe("AnalysisCapabilityUnavailableError");
      expect(defined.error.message).toContain("process exited");
      expect(
        (await commands()).filter((command) => command.startsWith("tsj ")),
      ).toHaveLength(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a type edit that settles after the close snapshot ran",
    async () => {
      const root = await createTestTempDirectory("rea-r2-late-");
      const release = join(root, "release");
      const { client, commands } = await startLoggedFakeClient(`
        let held = false;
        if (command.startsWith("to ")) {
          held = true;
          const timer = setInterval(() => {
            if (!require("node:fs").existsSync(${JSON.stringify(release)})) return;
            clearInterval(timer);
            process.stdout.write(JSON.stringify({ res: "", error: false, value: 0, code: 0 }) + "\\0");
          }, 10);
        }
       ${defaultRespond}
        if (held) continue;
      `);
      const defined = client.execute("define_native_data_types", {
        declarations: "struct packet { int len; };",
      });
      await waitFor(async () => {
        expect(
          (await commands()).some((command) => command.startsWith("to ")),
        ).toBe(true);
      });
      const closing = client.close();
      await writeFile(release, "");
      const closed = await closing;
      await defined;
      expect(closed.ok).toBe(true);
      if (!closed.ok) return;
      expect(closed.value).not.toBeNull();
      expect(closed.value).toMatchObject({
        session_edits: {
          status: "discarded",
          scope: "session-analysis-database",
          edits: ["type"],
        },
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a type-header load whose bound session retired before the load ran",
    async () => {
      const root = await createTestTempDirectory("rea-r2-gone-");
      const release = join(root, "release");
      const { client, commands } = await startLoggedFakeClient(`
        let held = false;
       if (command === "iSSj") process.exit(1);
       ${defaultRespond}
        if (command === "tk packet") res = "";
        else if (command.startsWith("to ")) {
          held = true;
          const timer = setInterval(() => {
            if (!require("node:fs").existsSync(${JSON.stringify(release)})) return;
            clearInterval(timer);
            process.stdout.write(JSON.stringify({ res: "", error: false, value: 0, code: 0 }) + "\\0");
          }, 10);
        }
       if (held) continue;
      `);
      const defined = client.execute("define_native_data_types", {
        declarations: "struct packet { int len; };",
      });
      await waitFor(async () => {
        expect(await commands()).toEqual([
          "tk packet",
          expect.stringContaining("to "),
        ]);
      });
      const retired = client.execute("list_segments", {});
      await writeFile(release, "");
      const refused = await defined;
      expect((await retired).ok).toBe(false);
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error._tag).toBe("AnalysisOutputError");
      expect(refused.error.message).toContain(
        "could not be verified in that session",
      );
      const log = await commands();
      expect(log.slice(0, 3)).toEqual([
        "tk packet",
        expect.stringContaining("to "),
        "iSSj",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "starts a fresh session for a plain read whose cached session stopped before its command ran",
    async () => {
      const root = await createTestTempDirectory("rea-r2-retry-");
      const starts = join(root, "starts");
      const { client, commands } = await startLoggedFakeClient(
        `
        ${defaultRespond}
        if (
          command === "izzj" &&
          require("node:fs").readFileSync(${JSON.stringify(starts)}, "utf8").length === 1
        ) {
          // The first served command schedules the exit, which follows after
          // the reply settles: the process stops while no command is running.
          setTimeout(() => process.exit(0), 170);
        }
      `,
        `
        if (!process.argv.includes("-version"))
          require("node:fs").appendFileSync(${JSON.stringify(starts)}, "1");
        process.on("exit", () => {
          if (!process.argv.includes("-version"))
            require("node:fs").appendFileSync(${JSON.stringify(starts)}, "E");
        });
      `,
      );
      const strings = await client.execute("list_strings", {});
      expect(strings.ok).toBe(true);
      await waitFor(async () => {
        expect(await readFile(starts, "utf8")).toContain("E");
      });
      let replacement: Awaited<ReturnType<typeof client.execute>> | undefined;
      for (let attempt = 0; attempt <= 10; attempt += 1) {
        const candidate = await client.execute("list_segments", {});
        if (candidate.ok) {
          replacement = candidate;
          break;
        }
        expect(candidate.error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(candidate.error.message).toContain(
          "exited before the command completed",
        );
        if (attempt === 10) throw new Error("the read never recovered");
      }
      if (replacement === undefined || !replacement.ok)
        throw new Error("unreachable");
      expect(replacement.value.result).not.toHaveLength(0);
      expect(await readFile(starts, "utf8")).toMatch(/^1E1+$/u);
      expect((await commands()).filter((one) => one === "iSSj")).toHaveLength(
        1,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "serves a plain read from a replacement whose analysis fails",
    async () => {
      const root = await createTestTempDirectory("rea-r2-plain-");
      const starts = join(root, "starts");
      const { client } = await startLoggedFakeClient(
        `
        let held = false;
        if (
          command === "izzj" &&
          require("node:fs").readFileSync(${JSON.stringify(starts)}, "utf8").length === 1
        ) {
          setTimeout(() => process.exit(0), 170);
        }
        if (
          command === "aaa" &&
          require("node:fs").readFileSync(${JSON.stringify(starts)}, "utf8").length >= 3
        ) {
          held = true;
          process.stdout.write(JSON.stringify({ res: "", error: false, value: 0, code: 0, logs: [{ type: "ERROR", origin: "cmd_anal", message: "Cannot analyze replacement" }] }) + "\\0");
        }
        ${defaultRespond}
        if (held) continue;
      `,
        `
        if (!process.argv.includes("-version"))
          require("node:fs").appendFileSync(${JSON.stringify(starts)}, "1");
        process.on("exit", () => {
          if (!process.argv.includes("-version"))
            require("node:fs").appendFileSync(${JSON.stringify(starts)}, "E");
        });
      `,
      );
      const strings = await client.execute("list_strings", {});
      expect(strings.ok).toBe(true);
      await waitFor(async () => {
        expect(await readFile(starts, "utf8")).toContain("E");
      });
      let replacement: Awaited<ReturnType<typeof client.execute>> | undefined;
      for (let attempt = 0; attempt <= 10; attempt += 1) {
        const candidate = await client.execute("list_segments", {});
        if (candidate.ok) {
          replacement = candidate;
          break;
        }
        expect(candidate.error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(candidate.error.message).toContain(
          "exited before the command completed",
        );
        if (attempt === 10) throw new Error("the read never recovered");
      }
      if (replacement === undefined || !replacement.ok)
        throw new Error("unreachable");
      expect(replacement.value.result).not.toHaveLength(0);
      expect(await readFile(starts, "utf8")).toMatch(/^1E1+$/u);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not retry a plain read over a session that retired holding unsaved edits",
    async () => {
      const root = await createTestTempDirectory("rea-r2-edits-");
      const dead = join(root, "dead");
      const { client, commands } = await startLoggedFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("CC.") && globalThis.__die) {
          // Mark death first; the exit itself follows well after, so the
          // manager has processed the exit before the next read starts.
          setTimeout(() => {
            require("node:fs").writeFileSync(${JSON.stringify(dead)}, "1");
          }, 20);
          setTimeout(() => process.exit(0), 170);
        }
      `,
        `if (
        !process.argv.includes("-version") &&
        !require("node:fs").existsSync(${JSON.stringify(dead)})) {
        require("node:fs").writeFileSync(${JSON.stringify(dead)}, "");
        globalThis.__die = true;
      }`,
      );
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      expect(annotated.ok).toBe(true);
      await waitFor(async () => {
        expect(await readFile(dead, "utf8")).toBe("1");
      });
      await waitFor(async () => {
        const probe = await client.execute("list_segments", {});
        if (probe.ok)
          throw new Error(
            "the session is still serving reads; waiting for its exit",
          );
        expect(probe.error.message).toContain("unsaved edits");
      });
      expect((await client.execute("list_segments", {})).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "waits for the version verdict on a cold availability read",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-cold-");
      const script = join(directory, "fake-radare2");
      await writeFile(
        script,
        `#!/usr/bin/env node
if (process.argv.includes("-version")) {
  setTimeout(() => {
    process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
    process.exit(0);
  }, 300);
  return;
}
process.stdout.write("\\0");
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {});
process.stdin.on("end", () => process.exit(0));
setTimeout(() => process.exit(0), 2000);
`,
      );
      await chmod(script, 0o755);
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });
      const availability = await provider.inspectAvailability();
      expect(availability.status).toBe("available");
      expect(
        provider
          .capabilities()
          .find(({ operation }) => operation === "list_procedures"),
      ).toMatchObject({ available: true });
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails a write whose complete reply carries an ERROR log",
    async () => {
      const client = await startFakeClient(`
        let held = false;
        if (command.startsWith("afn ")) {
          held = true;
          process.stdout.write(JSON.stringify({ res: "", error: false, value: 0, code: 0, logs: [{ type: "ERROR", origin: "cmd_anal", message: "Cannot rename here" }] }) + "\\0");
        }
        ${defaultRespond}
        if (held) continue;
      `);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        name: "renamed",
      });
      expect(annotated.ok).toBe(false);
      if (annotated.ok) return;
      expect(annotated.error.message).toContain("Cannot rename here");
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves the requested name when radare2 renames from the signature",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        if (state.name === undefined) state.name = "main";
        ${defaultRespond}
        if (command.startsWith("afs ")) { state.name = "signature_name"; res = ""; }
        else if (command.startsWith("afn ")) { state.name = command.slice(4).split(" ")[0]; res = ""; }
        else if (command.startsWith("afij")) res = JSON.stringify([{ name: state.name, addr: 4096, nbbs: 2, size: 64, signature: "int signature_name(void)" }]);
        else if (command.startsWith("pdfj")) res = JSON.stringify({ name: "main", size: 64, addr: 4096, ops: [{ disasm: "ret", offset: 4096 }] });
        else if (command.startsWith("pdc ")) res = "int main(void) { return 0; }";
        else if (command.startsWith("pdf ")) res = "main:\\n  ret\\n";
        else if (command === "aaa") res = "";
      `);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        name: "renamed",
        signature: "int signature_name(void)",
      });
      expect(annotated.ok).toBe(true);
      if (!annotated.ok) throw annotated.error;
      const dossier = (
        annotated.value.result as { dossier: { procedure: { name: string } } }
      ).dossier;
      expect(dossier.procedure.name).toBe("renamed");
      const log = await commands();
      const signatureAt = log.findIndex((one) => one.startsWith("afs "));
      const renameAt = log.findIndex((one) => one.startsWith("afn "));
      expect(signatureAt).toBeGreaterThanOrEqual(0);
      expect(renameAt).toBeGreaterThan(signatureAt);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a reply that carried another complete frame",
    async () => {
      const client = await startFakeClient(`
        if (command === "iSSj") {
          const reply = JSON.stringify({ res: JSON.stringify([{ name: ".text", vaddr: 4096, vsize: 4096, paddr: 1024 }]), error: false, value: 0, code: 0 });
          process.stdout.write(reply + "\\0" + reply + "\\0");
          return;
        }
        ${defaultRespond}
      `);
      const segments = await client.execute("list_segments", {});
      expect(segments.ok).toBe(false);
      if (segments.ok) return;
      expect(segments.error.message).toContain("carried additional output");
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports the lost unsaved edits before reading on a replacement session",
    async () => {
      const root = await createTestTempDirectory("rea-r2-loss-");
      const dead = join(root, "dead");
      const { client, commands } = await startLoggedFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("CC.") && globalThis.__die) {
          setTimeout(() => {
            require("node:fs").writeFileSync(${JSON.stringify(dead)}, "1");
          }, 20);
          setTimeout(() => process.exit(0), 170);
        }
      `,
        `if (
        !process.argv.includes("-version") &&
        !require("node:fs").existsSync(${JSON.stringify(dead)})) {
        require("node:fs").writeFileSync(${JSON.stringify(dead)}, "");
        globalThis.__die = true;
      }`,
      );
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      expect(annotated.ok).toBe(true);
      await waitFor(async () => {
        expect(await readFile(dead, "utf8")).toBe("1");
      });
      await waitFor(async () => {
        const probe = await client.execute("list_segments", {});
        if (probe.ok)
          throw new Error(
            "the session is still serving reads; waiting for its exit",
          );
        expect(probe.error.message).toContain("unsaved edits");
      });
      expect((await client.execute("list_segments", {})).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the lost-edit notice when a search's map inventory fails",
    async () => {
      const root = await createTestTempDirectory("rea-r2-loss-");
      const dead = join(root, "dead");
      const { client, commands } = await startLoggedFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("CC.")) {
          setTimeout(() => {
            require("node:fs").writeFileSync(${JSON.stringify(dead)}, "1");
          }, 20);
        }
        // The engine dies before the map inventory replies: the omj wait
        // hangs until the exit lands, so the provider sees the process die
        // in flight instead of reading a malformed frame.
        if (command === "omj") {
          setTimeout(() => process.exit(0), 30);
          continue;
        }
      `,
        `if (
        !process.argv.includes("-version") &&
        !require("node:fs").existsSync(${JSON.stringify(dead)})) {
        require("node:fs").writeFileSync(${JSON.stringify(dead)}, "");
      }`,
      );
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      expect(annotated.ok).toBe(true);
      await waitFor(async () => {
        expect(await readFile(dead, "utf8")).toBe("1");
      });
      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
      });
      expect(searched.ok).toBe(false);
      if (searched.ok) return;
      expect(searched.error.message).toContain("unsaved edits");
      expect(
        (await commands()).some((command) => command.startsWith("/amj")),
      ).toBe(false);
      expect((await client.execute("list_segments", {})).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails an annotate whose bound session retired before its block lookup",
    async () => {
      const { client } = await startLoggedFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("afij"))
          res = JSON.stringify([{ name: "main", addr: 4096, nbbs: 2, size: 64, realsz: 40 }]);
        if (command.startsWith("afbj")) {
          state.afbj = (state.afbj ?? 0) + 1;
          // The annotation's dossier resolves the procedure twice (named
          // and by address), each with one block lookup; the read on the
          // dossier under test is the one that dies.
          if (state.afbj < 2) res = "";
          else {
            setTimeout(() => process.exit(0), 30);
            continue;
          }
        }
      `,
      );
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      expect(annotated.ok, annotated.ok ? "ok" : "").toBe(false);
      if (annotated.ok) return;
      expect(annotated.error.message).toContain("exited");
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads the image base from the engine's file information",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command === "ij") res = JSON.stringify({ bin: { baddr: 5368709120 } });
        else if (command === "iSSj") res = JSON.stringify([{ name: ".text", vaddr: 5368709632, vsize: 4096, paddr: 1024, perm: "-r-x" }]);
      `);
      const image = await client.execute("inspect_native_load_image", {});
      expect(image.ok).toBe(true);
      if (!image.ok) throw image.error;
      expect(image.value.result).toMatchObject({
        status: "unsupported",
        observations: { image_base: "0x140000000" },
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "returns the cancellation that stopped the session during a bound write",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        let held = false;
        if (command.startsWith("CCu base64:")) held = true;
        ${defaultRespond}
        if (held) continue;
      `);
      const controller = new AbortController();
      const annotated = client.execute(
        "annotate_native_function",
        { procedure: "main", comment: "note" },
        { signal: controller.signal },
      );
      await waitFor(async () => {
        expect(
          (await commands()).some((one) => one.startsWith("CCu base64:")),
        ).toBe(true);
      });
      controller.abort();
      const cancelled = await annotated;
      expect(cancelled.ok).toBe(false);
      if (cancelled.ok) return;
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    },
  );

  it.skipIf(process.platform === "win32")(
    "returns the deadline that stopped the session during a bound write",
    async () => {
      const { client, commands } = await startLoggedFakeClient(
        `
        let held = false;
        if (command.startsWith("CCu base64:")) held = true;
        ${defaultRespond}
        if (held) continue;
      `,
        "",
        { REA_DEBUGGER_COMMAND_DEADLINE_MS: "500" },
      );
      const annotated = client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      await waitFor(async () => {
        expect(
          (await commands()).some((one) => one.startsWith("CCu base64:")),
        ).toBe(true);
      });
      const timedOut = await annotated;
      expect(timedOut.ok).toBe(false);
      if (timedOut.ok) return;
      expect(timedOut.error._tag).toBe("AnalysisTimeoutError");
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails an annotation whose session retired before its dossier was read",
    async () => {
      const root = await createTestTempDirectory("rea-r2-dossier-");
      const release = join(root, "release");
      const { client, commands } = await startLoggedFakeClient(`
        let held = false;
        if (command.startsWith("CC.")) {
          held = true;
          const timer = setInterval(() => {
            if (!require("node:fs").existsSync(${JSON.stringify(release)})) return;
            clearInterval(timer);
            process.stdout.write(JSON.stringify({ res: state.comment ?? "", error: false, value: 0, code: 0 }) + "\\0");
          }, 10);
        }
        if (command.startsWith("pdf ")) process.exit(1);
        ${defaultRespond}
        if (held) continue;
      `);
      const annotated = client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      await waitFor(async () => {
        expect((await commands()).some((one) => one.startsWith("CC."))).toBe(
          true,
        );
      });
      const assembly = client.execute("procedure_assembly", {
        procedure: "main",
      });
      await writeFile(release, "");
      expect((await assembly).ok).toBe(false);
      const failed = await annotated;
      expect(failed.ok).toBe(false);
      if (failed.ok) return;
      expect(failed.error._tag).toBe("AnalysisOutputError");
      expect(failed.error.message).toContain(
        "could not be verified in that session",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "serializes type loads through their verification",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
       if (command.startsWith("to ")) {
         res = "";
         state.layout = require("node:fs").readFileSync(command.slice(3), "utf8").includes("width") ? "Y" : "X";
         state.loaded = true;
       } else if (command.startsWith("tsj packet")) res = JSON.stringify({ name: "packet", format: state.layout ?? "X", fields: [{ name: "len", type: "int", offset: 0, size: 4 }] });
        if (command === "tk packet") res = state.loaded ? "struct\\n" : "";
     `);
      const first = await client.execute("define_native_data_types", {
        declarations: "struct packet { int len; };",
      });
      expect(first.ok).toBe(true);
      const again = client.execute("define_native_data_types", {
        declarations: "struct packet { int len; };",
      });
      const wider = client.execute("define_native_data_types", {
        declarations: "struct packet { int len; int width; };",
      });
      const results = await Promise.all([again, wider]);
      for (const result of results) {
        expect(result?.ok).toBe(false);
        if (!result?.ok)
          expect(result.error.userMessage).toContain(
            "The analysis database already holds packet",
          );
      }
      const order = (await commands())
        .filter((one) => one === "tsj packet" || one.startsWith("to "))
        .map((one) => (one === "tsj packet" ? "tsj" : "to"));
      expect(order).toEqual(["to", "tsj"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a type whose declaration the header repeats once",
    async () => {
      const client = await startFakeClient(
        `
        ${defaultRespond}
       if (command.startsWith("to ")) { res = ""; loaded = true; }
       else if (command.startsWith("tsj packet")) res = loaded ? '{"name":"packet","fields":[]}' : '{}';
        if (command === "tk packet") res = loaded ? "struct\\n" : "";
     `,
        "let loaded = false;",
      );
      const defined = await client.execute("define_native_data_types", {
        declarations:
          "struct packet { int len; }; /* struct packet { int len; } */",
      });
      expect(defined.ok).toBe(true);
      if (!defined.ok) throw defined.error;
      expect(defined.value.result).toMatchObject({
        types: [{ id: "packet", status: "defined" }],
      });
      expect((defined.value.result as { types: unknown[] }).types).toHaveLength(
        1,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a name whose held kind no longer matches the declaration",
    async () => {
      const fields = [
        { name: "a", type: "int", offset: 0, size: 4 },
        { name: "b", type: "int", offset: 0, size: 4 },
      ];
      const client = await startFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("to ")) { res = ""; loaded += 1; }
        else if (command === "tk Item") res = loaded >= 1 ? "union\\n" : "";
        else if (command === "tsj Item")
          res =
            loaded >= 1
              ? JSON.stringify({ name: "Item", format: "0dd a b", fields: ${JSON.stringify(fields)} })
              : "";
      `,
        "let loaded = 0;",
      );
      const first = await client.execute("define_native_data_types", {
        declarations: "union Item { int a; int b; };",
      });
      if (!first.ok) throw first.error;
      expect(first.ok).toBe(true);
      expect((first.value.result as { types: unknown[] }).types).toMatchObject([
        { id: "Item", kind: "union", status: "defined" },
      ]);
      const second = await client.execute("define_native_data_types", {
        declarations: "struct Item { int a; int b; };",
      });
      expect(second.ok).toBe(false);
      if (!second.ok)
        expect(second.error.userMessage).toContain(
          "The analysis database already holds Item",
        );
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a type a header declares under two kinds as the kind it loads",
    async () => {
      const client = await startFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("to ")) { res = ""; loaded = true; }
        else if (command === "tk Packet") res = loaded ? "union\\n" : "";
        else if (command === "tsj Packet")
          res =
            loaded
              ? JSON.stringify({ name: "Packet", format: "0dd a b", fields: [{ name: "a", type: "int", offset: 0, size: 4 }, { name: "b", type: "int", offset: 0, size: 4 }] })
              : "";
      `,
        "let loaded = false;",
      );
      const defined = await client.execute("define_native_data_types", {
        declarations:
          "#if 0\nstruct Packet { int a; };\n#endif\nunion Packet { int a; int b; };",
      });
      expect(defined.ok).toBe(true);
      if (!defined.ok) throw defined.error;
      expect(
        (defined.value.result as { types: unknown[] }).types,
      ).toMatchObject([{ id: "Packet", kind: "union", status: "defined" }]);
    },
  );
  it.skipIf(process.platform === "win32")(
    "reports the kind radare2 names before reading a layout",
    async () => {
      const fields = [
        { name: "a", type: "int", offset: 0, size: 4 },
        { name: "b", type: "int", offset: 0, size: 4 },
      ];
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command === "tk UPair") res = "union\\n";
        else if (command === "tsj UPair") res = JSON.stringify({ name: "UPair", format: "0dd a b", fields: ${JSON.stringify(fields)} });
        else if (command === "tss UPair") res = "4";
        else if (command === "tk Pair") res = "struct\\n";
        else if (command === "tsj Pair") res = JSON.stringify({ name: "Pair", format: "dd a b", fields: ${JSON.stringify(fields)} });
        else if (command === "tss Pair") res = "8";
        else if (command === "tk myint") res = "typedef\\n";
        else if (command === "tk int") res = "type\\n";
        else if (command === "tss int") res = "4";
        else if (command === "tk nosuchtype") res = "";
        else if (command === "tk callback_t") res = "func\\n";
      `);
      const inspect = async (type: string) => {
        const inspected = await client.execute("inspect_native_data_type", {
          type,
        });
        expect(inspected.ok).toBe(true);
        if (!inspected.ok) throw inspected.error;
        return inspected.value.result;
      };
      expect(await inspect("UPair")).toMatchObject({
        kind: "union",
        size_bytes: 4,
        total_fields: 2,
        truncated: false,
      });
      expect(await inspect("Pair")).toMatchObject({
        kind: "struct",
        size_bytes: 8,
        total_fields: 2,
      });
      expect(await inspect("myint")).toMatchObject({
        kind: "typedef",
        referenced_type: "int",
      });
      expect(await inspect("int")).toMatchObject({
        kind: "scalar",
        size_bytes: 4,
        total_fields: 0,
      });
      expect(await inspect("nosuchtype")).toMatchObject({
        status: "unavailable",
        kind: "unavailable",
      });
      expect(await inspect("callback_t")).toMatchObject({
        status: "available",
        kind: "unsupported",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads callees from the whole procedure body and reports each once",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("axffj")) res = JSON.stringify([
          { type: "CALL", at: 8196, ref: 12288, name: "helper" },
          { type: "DATA", at: 8200, ref: 16384, name: "table" },
          { type: "CALL", at: 8204, ref: 12288, name: "helper" },
        ]);
      `);
      const callees = await client.execute("procedure_callees", {
        procedure: "main",
      });
      expect(callees.ok).toBe(true);
      if (!callees.ok) throw callees.error;
      expect(callees.value.result).toEqual(["0x3000"]);
      expect((await commands()).filter((one) => one.startsWith("axf"))).toEqual(
        ["axffj @ main"],
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not launch the engine for an already-cancelled first read",
    async () => {
      const marker = join(
        await createTestTempDirectory("rea-r2-cancel-"),
        "launched",
      );
      const client = await startFakeClient(
        defaultRespond,
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes");`,
      );
      const controller = new AbortController();
      controller.abort();
      const read = await client.execute(
        "list_segments",
        {},
        { signal: controller.signal },
      );
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.error._tag).toBe("AnalysisCancelledError");
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keys the cached version verdict to the executable discovery resolved",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-version-");
      const modern = join(directory, "modern");
      const older = join(directory, "older");
      await Promise.all([mkdir(modern), mkdir(older)]);
      const writeRadare2 = (directory: string, version: string) =>
        writeFile(
          join(directory, "radare2"),
          `#!/bin/sh\necho "radare2 ${version} +0 abi:174 @ darwin-arm_64"\n`,
          { mode: 0o755 },
        );
      await writeRadare2(modern, "6.2.6");
      await writeRadare2(older, "6.0.4");
      const settled = (provider: Radare2AnalysisProvider) =>
        waitFor(async () => {
          const availability = await provider.inspectAvailability();
          if (availability.code === "runtime_unavailable")
            throw new Error("version probe still running");
          return availability;
        });
      const supportedFirst = new Radare2AnalysisProvider({
        REA_R2_COMMAND: "radare2",
        PATH: `${modern}${delimiter}${older}`,
      });
      expect((await settled(supportedFirst)).status).toBe("available");
      await rm(join(modern, "radare2"));
      expect((await supportedFirst.inspectAvailability()).code).toBe(
        "unsupported_version",
      );
      const replaced = await settled(supportedFirst);
      expect(replaced).toMatchObject({
        status: "unavailable",
        code: "unsupported_version",
      });
      expect(replaced.reason).toContain(join(older, "radare2"));

      await writeRadare2(modern, "6.2.6");
      const unsupportedFirst = new Radare2AnalysisProvider({
        REA_R2_COMMAND: "radare2",
        PATH: `${older}:${modern}`,
      });
      expect((await settled(unsupportedFirst)).code).toBe(
        "unsupported_version",
      );
      await rm(join(older, "radare2"));
      expect((await unsupportedFirst.inspectAvailability()).status).toBe(
        "available",
      );
      expect((await settled(unsupportedFirst)).status).toBe("available");
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves a symlinked PATH entry without normalizing its dot segments",
    async () => {
      const root = await createTestTempDirectory("rea-r2-path-");
      const installed = join(root, "srv", "bin");
      await mkdir(installed, { recursive: true });
      await writeFile(
        join(installed, "radare2"),
        `#!/bin/sh\necho "radare2 6.2.6 +0 abi:174 @ darwin-arm_64"\n`,
        { mode: 0o755 },
      );
      const current = join(root, "srv", "current");
      await mkdir(current, { recursive: true });
      const opt = join(root, "opt");
      await mkdir(opt, { recursive: true });
      await symlink(current, join(opt, "link"));
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: "radare2",
        PATH: `${join(opt, "link")}/../bin`,
      });
      const availability = await waitFor(async () => {
        const settled = await provider.inspectAvailability();
        if (settled.code === "runtime_unavailable")
          throw new Error("version probe still running");
        return settled;
      });
      expect(availability.status).toBe("available");
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves a bare radare2 past a PATH candidate that cannot launch",
    async () => {
      const root = await createTestTempDirectory("rea-r2-launch-");
      const broken = join(root, "broken");
      const working = join(root, "working");
      await mkdir(broken, { recursive: true });
      await mkdir(working, { recursive: true });
      const brokenCommand = join(broken, "radare2");
      await writeFile(brokenCommand, "#!/nonexistent/interpreter\n", {
        mode: 0o755,
      });
      await writeFile(join(working, "radare2"), fakeProvider, {
        mode: 0o755,
      });
      const searchPath = [broken, working, dirname(process.execPath)].join(
        delimiter,
      );
      const settledAvailability = async (provider: Radare2AnalysisProvider) =>
        waitFor(async () => {
          const settled = await provider.inspectAvailability();
          if (settled.code === "runtime_unavailable")
            throw new Error("version probe still running");
          return settled;
        });

      const provider = new Radare2AnalysisProvider({ PATH: searchPath });
      expect(await settledAvailability(provider)).toMatchObject({
        status: "available",
        code: null,
        diagnostics: { command: join(working, "radare2") },
      });

      const undiscovered = new Radare2AnalysisProvider({ PATH: searchPath });
      const client = undiscovered.createClient(target);
      onTestFinished(async () => {
        await client.close();
      });
      const listed = await client.execute("list_segments", {});
      expect(listed.ok).toBe(true);

      const couldNotStart = {
        status: "unavailable",
        code: "executable_missing",
      };
      const alone = new Radare2AnalysisProvider({
        PATH: broken + delimiter + dirname(process.execPath),
      });
      const aloneAvailability = await settledAvailability(alone);
      expect(aloneAvailability).toMatchObject(couldNotStart);
      expect(aloneAvailability.reason).toContain("could not start it");
      expect(aloneAvailability.reason).toContain(brokenCommand);

      const configured = new Radare2AnalysisProvider({
        REA_R2_COMMAND: brokenCommand,
        PATH: searchPath,
      });
      const configuredAvailability = await settledAvailability(configured);
      expect(configuredAvailability).toMatchObject(couldNotStart);
      expect(configuredAvailability.reason).toContain("could not start it");
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses unimplemented operations and supports executable targets only",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-provider-");
      const script = join(directory, "fake-radare2");
      await writeFile(script, fakeProviderScript(defaultRespond));
      await chmod(script, 0o755);
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });
      const client = provider.createClient(target);
      const refused = await client.execute(
        "not_a_radare2_operation" as never,
        {},
      );
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error._tag).toBe("AnalysisCapabilityUnavailableError");

      expect(provider.inspectTargetSupport(target)).toMatchObject({
        status: "supported",
      });
      expect(
        provider.inspectTargetSupport({
          path: "/tmp/app.asar",
          sha256: "c".repeat(64),
          kind: "archive",
          format: "asar",
        }),
      ).toMatchObject({
        status: "unsupported",
        code: "target_kind_unsupported",
      });
      const profiled = await provider.resolveAnalysisProfile(target);
      expect(profiled.ok).toBe(true);
      if (profiled.ok) {
        const { profile } = profiled.value;
        expect(profile).not.toBeNull();
        if (profile !== null) {
          expect(profile.provider).toMatchObject({
            id: "radare2",
            name: "Radare2",
            version: expect.stringMatching(/^\d+\.\d+\.\d+/u),
          });
          expect(profile.parameters).toMatchObject({
            target_sha256: target.sha256,
            format: target.format,
            architecture: target.architecture,
          });
          const reparsed = await provider.resolveAnalysisProfile(target);
          expect(reparsed.ok).toBe(true);
          if (reparsed.ok && reparsed.value.profile !== null)
            expect(reparsed.value.profile).toEqual(profile);
        }
      }
      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "stamps the selected profile identity onto every execution result",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-provider-");
      const script = join(directory, "fake-radare2");
      await writeFile(script, fakeProviderScript(defaultRespond));
      await chmod(script, 0o755);
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });
      const resolved = await provider.resolveAnalysisProfile(target);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok || resolved.value.profile === null) return;
      const profile = resolved.value.profile;
      const client = provider.createClient(target, profile);
      onTestFinished(async () => {
        await client.close();
      });
      const health = await client.execute("health", {});
      expect(health.ok).toBe(true);
      if (health.ok) expect(health.value.provider).toEqual(profile.provider);
      const segments = await client.execute("list_segments", {});
      expect(segments.ok).toBe(true);
      if (segments.ok)
        expect(segments.value.provider).toEqual(profile.provider);
      const unbound = provider.createClient(target);
      try {
        const fallback = await unbound.execute("list_segments", {});
        expect(fallback.ok).toBe(true);
        if (fallback.ok)
          expect(fallback.value.provider).toEqual(provider.identity());
      } finally {
        await unbound.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "decodes 64-bit addresses without rounding them through JSON numbers",
    async () => {
      const base = "18446603336221196288";
      const entry = "18446603336221200385";
      const client = await startFakeClient(
        `if (command === "aaa") res = "";
    else if (command === "aflj") res = '[{"name":"high","addr":${entry},"size":64}]';
    else if (command === "isj") res = '[{"name":"high","vaddr":${entry},"type":"FUNC","bind":"GLOBAL"}]';
    else if (command === "iSSj") res = '[{"name":"LOAD0","vaddr":${base},"vsize":4096,"perm":"-r-x"}]';
    else if (command === "iej") res = '[{"vaddr":${entry},"type":"program"}]';
    else if (command.startsWith("afij")) res = '[{"name":"high","addr":${entry},"nbbs":1,"size":64}]';
    else if (command.startsWith("axffj")) res = '[{"type":"CALL","ref":${entry}}]';
    else if (command.startsWith("axtj")) res = '[{"from":${entry},"type":"CALL"}]';
    else if (command === "iSj") res = '[{"name":".text","vaddr":${base},"vsize":4096,"paddr":1024,"size":4096}]';
    else if (command === "ij") res = '{"bin":{"baddr":${base}}}';
    else res = "";`,
      );

      const procedures = await client.execute("list_procedures", {});
      expect(procedures.ok).toBe(true);
      if (!procedures.ok) throw procedures.error;
      expect(procedures.value.result).toMatchObject([
        { address: "0xffff800000001001", value: "high" },
      ]);

      const segments = await client.execute("list_segments", {});
      expect(segments.ok).toBe(true);
      if (!segments.ok) throw segments.error;
      expect(segments.value.result).toMatchObject([
        {
          start: "0xffff800000000000",
          end: "0xffff800000001000",
        },
      ]);

      const image = await client.execute("inspect_native_load_image", {});
      expect(image.ok).toBe(true);
      if (!image.ok) throw image.error;
      expect(image.value.result).toMatchObject({
        status: "unsupported",
        observations: {
          image_base: "0xffff800000000000",
          entry_points: ["0xffff800000001001"],
          mappings: [
            {
              start: "0xffff800000000000",
              end: "0xffff800000001000",
              length: 4096,
            },
          ],
        },
      });

      const located = await client.execute("address_to_file_offset", {
        address: "0xffff800000000401",
      });
      expect(located.ok).toBe(true);
      if (!located.ok) throw located.error;
      expect(located.value.result).toMatchObject({
        address: "0xffff800000000401",
        file_offset: 1024 + 0x401,
      });

      const callers = await client.execute("procedure_callers", {
        procedure: "high",
      });
      expect(callers.ok).toBe(true);
      if (!callers.ok) throw callers.error;
      expect(callers.value.result).toEqual(["0xffff800000001001"]);

      const callees = await client.execute("procedure_callees", {
        procedure: "high",
      });
      expect(callees.ok).toBe(true);
      if (!callees.ok) throw callees.error;
      expect(callees.value.result).toEqual(["0xffff800000001001"]);

      const xrefs = await client.execute("xrefs", {
        address: "0xffff800000000401",
      });
      expect(xrefs.ok).toBe(true);
      if (!xrefs.ok) throw xrefs.error;
      expect(xrefs.value.result).toEqual(["0xffff800000001001"]);

      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "propagates a failed caller lookup instead of reporting fewer callers",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command.startsWith("afij @ 0x2000")) process.exit(1);
      `);
      const callers = await client.execute("procedure_callers", {
        procedure: "main",
      });
      expect(callers.ok).toBe(false);
      if (!callers.ok)
        expect(callers.error.message).toContain("process exited");
      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps analysis retryable when aaa reports a failed command",
    async () => {
      const client = await startFakeClient(
        `if (command === "aaa") {
      analyses += 1;
      error = analyses === 1;
    } else if (command === "aflj") res = JSON.stringify([{ name: "main", addr: 4096, size: 64 }]);
    else res = "";`,
        "let analyses = 0;",
      );

      const failed = await client.execute("list_procedures", {});
      expect(failed.ok).toBe(false);
      if (failed.ok) throw new Error("expected the first analysis to fail");
      expect(failed.error._tag).toBe("AnalysisOutputError");
      expect(failed.error.message).toContain("aaa analysis failed");

      const retried = await client.execute("list_procedures", {});
      expect(retried.ok).toBe(true);
      if (!retried.ok) throw retried.error;
      expect(retried.value.result).toMatchObject([
        { address: "0x1000", value: "main" },
      ]);

      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails a read when radare2 reports a command error",
    async () => {
      const client = await startFakeClient(
        `if (command === "aaa") res = "";
    else if (command.startsWith("pdc")) error = true;
    else res = "";`,
      );

      const result = await client.execute("procedure_pseudo_code", {
        procedure: "main",
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected the pseudo-code read to fail");
      expect(result.error._tag).toBe("AnalysisOutputError");
      expect(result.error.message).toContain("failed in radare2");

      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports only the declared types radare2 actually loaded",
    async () => {
      const client = await startFakeClient(
        `if (command === "aaa") res = "";
   else if (command.startsWith("to ")) { res = ""; loaded = true; }
    else if (command === "tk Real") res = loaded ? "struct\\n" : "";
   else if (command.startsWith("tsj Real")) res = loaded ? '{"name":"Real","fields":[{"name":"x","type":"int","offset":0,"size":4}]}' : '{}';
    else if (command.startsWith("tsj Ghost")) res = '{}';
    else if (command.startsWith("tss Real")) res = loaded ? "4" : "";
    else res = "";`,
        "let loaded = false;",
      );

      const result = await client.execute("define_native_data_types", {
        declarations: "struct Real { int x; };\n// struct Ghost { int x; };",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw result.error;
      expect(result.value.result).toMatchObject({
        types: [
          {
            id: "Real",
            name: "Real",
            kind: "struct",
            size_bytes: 4,
            status: "defined",
          },
        ],
      });

      expect(await client.close()).toEqual({
        ok: true,
        value: {
          session_edits: {
            status: "discarded",
            scope: "session-analysis-database",
            edits: ["type"],
          },
        },
      });
      expect(client.unsavedCloseReport?.()).toBeNull();
    },
  );

  it("refuses a universal Mach-O target instead of analyzing one slice", () => {
    const provider = new Radare2AnalysisProvider({});
    const universal: BinaryTarget = {
      path: "/tmp/universal.bin",
      sha256: "b".repeat(64),
      kind: "executable",
      format: "mach-o-universal",
      architecture: "arm64",
      availableArchitectures: ["arm64", "x86_64"],
      universalSlice: { offset: 0, size: 4096 },
    };
    expect(provider.inspectTargetSupport(universal)).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });

  it.skipIf(process.platform === "win32")(
    "reads a pdfj reply's ops array",
    async () => {
      const client = await startFakeClient(
        `if (command === "aaa") res = "";
    else if (command.startsWith("afij")) res = '[{"name":"obj","addr":4096,"nbbs":1,"size":4}]';
    else if (command.startsWith("pdfj")) res = '{"name":"obj","size":4,"addr":4096,"ops":[{"disasm":"ret","offset":4096}]}';
    else res = "";`,
      );

      const result = await client.execute("read_function_instructions", {
        procedure: "obj",
      });
      expect(result.ok).toBe(true);
      if (result.ok)
        expect(result.value.result).toMatchObject({ instructions: ["ret"] });

      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "launches the executable each startup attempt verified once discovery moved on",
    async () => {
      const root = await createTestTempDirectory("rea-r2-rebind-");
      const first = join(root, "first");
      const second = join(root, "second");
      const launches = join(root, "launches.log");
      const record = (label: string) =>
        `if (!process.argv.includes("-version"))` +
        `require("node:fs").appendFileSync(${JSON.stringify(launches)}, ${JSON.stringify(`launch ${label}\n`)});`;
      await Promise.all([mkdir(first), mkdir(second)]);
      await writeFile(
        join(first, "radare2"),
        fakeProviderScript(
          `if (command === "iSSj") res = JSON.stringify([{ name: "FIRST", vaddr: 4096, vsize: 4096, perm: "-r-x" }]);
      else if (command.startsWith("/xj")) process.exit(1);`,
          record("first"),
        ),
      );
      await writeFile(
        join(second, "radare2"),
        fakeProviderScript(
          `if (command === "iSSj") res = JSON.stringify([{ name: "SECOND", vaddr: 4096, vsize: 4096, perm: "-r-x" }]);`,
          record("second"),
        ),
      );
      await Promise.all(
        [first, second].map((directory) =>
          chmod(join(directory, "radare2"), 0o755),
        ),
      );
      const client = new Radare2AnalysisProvider({
        REA_R2_COMMAND: "radare2",
        PATH: `${first}${delimiter}${second}${delimiter}${process.env.PATH ?? ""}`,
      }).createClient(target);
      onTestFinished(async () => {
        await client.close();
      });

      const fromFirst = await client.execute("list_segments", {});
      if (!fromFirst.ok) throw fromFirst.error;
      expect(fromFirst.value.result).toMatchObject([{ name: "FIRST" }]);
      expect((await client.execute("search_bytes", { pattern: "90" })).ok).toBe(
        false,
      );
      await rm(join(first, "radare2"));
      const fromSecond = await client.execute("list_segments", {});
      if (!fromSecond.ok) throw fromSecond.error;
      expect(fromSecond.value.result).toMatchObject([{ name: "SECOND" }]);
      expect(await readFile(launches, "utf8")).toBe(
        "launch first\nlaunch second\n",
      );
      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a settled probe whose banner names no version, and keeps retrying one that could not run",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-banner-");
      const probes = join(directory, "probes.log");
      const banner = join(directory, "radare2");
      await writeFile(
        banner,
        `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(probes)}, "probe\\n");
process.stdout.write("radare2 custom-build +0 abi:174 @ darwin-arm_64\\n");
`,
      );
      await chmod(banner, 0o755);
      const provider = new Radare2AnalysisProvider({
        REA_R2_COMMAND: banner,
        PATH: process.env.PATH ?? "",
      });
      const settled = () =>
        waitFor(async () => {
          const availability = await provider.inspectAvailability();
          if (availability.code === "runtime_unavailable")
            throw new Error("version probe still running");
          return availability;
        });
      const unrecognized = await settled();
      expect(unrecognized).toMatchObject({
        status: "unavailable",
        code: "unsupported_version",
      });
      expect(unrecognized.reason).toContain("could not read a radare2 version");
      for (let call = 0; call < 3; call += 1)
        await provider.inspectAvailability();
      expect(await readFile(probes, "utf8")).toBe("probe\n");

      const flaky = join(directory, "flaky");
      await writeFile(
        flaky,
        `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(probes)}, "run\\n");
process.exit(3);
`,
      );
      await chmod(flaky, 0o755);
      const retrying = new Radare2AnalysisProvider({
        REA_R2_COMMAND: flaky,
        PATH: process.env.PATH ?? "",
      });
      const runs = async () =>
        (await readFile(probes, "utf8"))
          .split("\n")
          .filter((line) => line === "run").length;
      await waitFor(async () => {
        await retrying.inspectAvailability();
        expect(await runs()).toBeGreaterThanOrEqual(3);
      });
      expect((await retrying.inspectAvailability()).code).toBe(
        "runtime_unavailable",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "stages the type header where radare2 can read it when the temp path holds whitespace",
    async () => {
      const root = await createTestTempDirectory("rea-r2-types-");
      const spaced = join(root, "rea r2 space");
      const log = join(root, "commands.log");
      const script = join(root, "fake-radare2");
      await mkdir(spaced);
      await writeFile(
        script,
        fakeProviderScript(
          `if (command.startsWith("to ")) {
        // Loaded only when the staged header is actually readable: a delete
        // that raced the open must fail the load, not pass silently.
        const header = command.slice("to ".length);
        loaded = require("node:fs").existsSync(header) &&
          require("node:fs").readFileSync(header, "utf8").includes("struct packet");
        res = "";
      }
     else if (command.startsWith("tsj packet")) res = loaded ? '{"name":"packet","format":"d len","fields":[{"name":"len","type":"int","offset":0,"size":4}]}' : '{}';
     else if (command.startsWith("tss packet")) res = loaded ? "4" : "";
      else if (command === "tk packet") res = loaded ? "struct\\n" : "";
     else res = "";`,
          `let loaded = false;
      globalThis.__reaLog = (line) => require("node:fs").appendFileSync(${JSON.stringify(log)}, line + "\\n");`,
        ),
      );
      await chmod(script, 0o755);
      vi.stubEnv("TMPDIR", spaced);
      const client = new Radare2AnalysisProvider({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
        TMPDIR: spaced,
      }).createClient(target);
      onTestFinished(async () => {
        await client.close();
        vi.unstubAllEnvs();
      });

      const defined = await client.execute("define_native_data_types", {
        declarations: "struct packet { int len; };",
      });
      expect(defined.ok).toBe(true);
      if (!defined.ok) throw defined.error;
      expect(defined.value.result).toMatchObject({
        types: [{ id: "packet", status: "defined" }],
      });
      const loads = (await readFile(log, "utf8"))
        .split("\n")
        .filter((command) => command.startsWith("to "));
      expect(loads).toEqual([
        expect.stringMatching(
          /^to \/tmp\/rea-r2-types-[A-Za-z0-9]{6}\/types\.h$/u,
        ),
      ]);
      const header = loads[0]?.slice("to ".length) ?? "";
      await expect(access(dirname(header))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads only the bytes radare2 maps, never its fill bytes",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "omj") res = JSON.stringify([{ from: 4096, to: 4100 }, { from: 4101, to: 4106 }]);
        else if (command.startsWith("pxj")) res = JSON.stringify(Array.from({ length: Number(command.split(" ")[1]) }, (_, index) => index));
      `);

      const across = await client.execute("read_bytes", {
        address: "0x1000",
        length: 16,
      });
      expect(across.ok).toBe(true);
      if (!across.ok) throw across.error;
      expect(across.value.result).toEqual({
        address: "0x1000",
        requested_bytes: 16,
        returned_bytes: 11,
        bytes_hex: "000102030405060708090a",
        complete: false,
      });
      expect(across.value.limitations.join(" ")).toContain(
        "radare2 maps only 11 of the 16 requested bytes from 0x1000",
      );

      const inside = await client.execute("read_bytes", {
        address: "0x1006",
        length: 8,
      });
      expect(inside.ok).toBe(true);
      if (!inside.ok) throw inside.error;
      expect(inside.value.result).toMatchObject({
        requested_bytes: 8,
        returned_bytes: 5,
        complete: false,
      });

      const unmapped = await client.execute("read_bytes", {
        address: "0x100b",
        length: 4,
      });
      expect(unmapped.ok).toBe(true);
      if (!unmapped.ok) throw unmapped.error;
      expect(unmapped.value.result).toEqual({
        address: "0x100b",
        requested_bytes: 4,
        returned_bytes: 0,
        bytes_hex: "",
        complete: false,
      });
      expect(unmapped.value.limitations.join(" ")).toContain(
        "radare2 maps none of the 4 requested bytes from 0x100b",
      );
      expect(
        (await commands()).filter((command) => command.startsWith("pxj")),
      ).toEqual(["pxj 11 @ 0x1000", "pxj 5 @ 0x1006"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "stops a read at a gap between two mapped ranges",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "omj") res = JSON.stringify([{ from: 4096, to: 4100 }, { from: 4105, to: 4110 }]);
        else if (command.startsWith("pxj")) res = JSON.stringify(Array.from({ length: Number(command.split(" ")[1]) }, (_, index) => index));
      `);

      const beforeGap = await client.execute("read_bytes", {
        address: "0x1000",
        length: 16,
      });
      if (!beforeGap.ok) throw beforeGap.error;
      expect(beforeGap.value.result).toMatchObject({
        returned_bytes: 5,
        complete: false,
      });
      const afterGap = await client.execute("read_bytes", {
        address: "0x1009",
        length: 16,
      });
      if (!afterGap.ok) throw afterGap.error;
      expect(afterGap.value.result).toMatchObject({
        requested_bytes: 16,
        returned_bytes: 6,
        complete: false,
      });
      expect(
        (await commands()).filter((command) => command.startsWith("pxj")),
      ).toEqual(["pxj 5 @ 0x1000", "pxj 6 @ 0x1009"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "splits a large mapped read into bounded frame replies",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "omj") res = JSON.stringify([{ from: 4096, to: 3004095 }]);
        else if (command.startsWith("pxj")) res = JSON.stringify(Array.from({ length: Number(command.split(" ")[1]) }, (_, index) => index % 256));
      `);
      const large = await client.execute("read_bytes", {
        address: "0x1000",
        length: 2500000,
      });
      if (!large.ok) throw large.error;
      expect(large.value.result).toMatchObject({
        requested_bytes: 2500000,
        returned_bytes: 2500000,
        complete: true,
      });
      const hex = (large.value.result as { bytes_hex: string }).bytes_hex;
      expect(hex.slice(0, 16)).toBe("0001020304050607");
      expect(hex.slice(-16)).toBe("98999a9b9c9d9e9f");
      expect(
        (await commands()).filter((command) => command.startsWith("pxj")),
      ).toEqual([
        "pxj 1048576 @ 0x1000",
        "pxj 1048576 @ 0x101000",
        "pxj 402848 @ 0x201000",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds each native search to the ranges it reports as searched",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 4096, perm: "-r-x" }, { name: "LOAD1", vaddr: 12288, vsize: 4096, perm: "-r--" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 8191, name: "fmap.LOAD0" }, { from: 12288, to: 16383, name: "fmap.LOAD1" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify(command.includes("search.from=0x1000,") ? [{ addr: 4096 }, { addr: 4096 }] : [{ addr: 12288 }]);
        else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x1000,") ? [{ addr: 4096, size: 4, opstr: "mov x0, x1" }, { addr: 4100, size: 4, opstr: "movz w0, 1" }] : [] });
      `);

      const searched = await client.execute("search_bytes", { pattern: "90" });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [
          { address: "0x1000", segment: "LOAD0" },
          { address: "0x3000", segment: "LOAD1" },
        ],
        searched: {
          blocks: [
            { segment: "LOAD0", start: "0x1000", end: "0x1fff", bytes: 4096 },
            { segment: "LOAD1", start: "0x3000", end: "0x3fff", bytes: 4096 },
          ],
          bytes: 8192,
        },
        complete: true,
        next_cursor: null,
      });
      expect((await commands()).filter((one) => one.startsWith("/xj"))).toEqual(
        [
          "/xj 90 @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=1001",
          "/xj 90 @e:search.in=io.maps,search.flags=false,search.from=0x3000,search.to=0x4000,search.maxhits=1001",
        ],
      );

      const instructions = await client.execute("search_instructions", {
        mnemonic: "mov",
      });
      expect(instructions.ok).toBe(true);
      if (!instructions.ok) throw instructions.error;
      expect(instructions.value.result).toMatchObject({
        matches: [{ address: "0x1000", mnemonic: "mov", bytes: "d50323bf" }],
        searched: {
          scope: "program",
          ranges: [
            { start: "0x1000", end: "0x1fff" },
            { start: "0x3000", end: "0x3fff" },
          ],
          instructions: 2,
          first: "0x1000",
          last: "0x1004",
        },
        complete: true,
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=1001",
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x3000,search.to=0x4000,search.maxhits=1001",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "resumes a truncated instruction search from its cursor",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 8192, perm: "-r-x" }]);
        else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x1004,") ? [{ addr: 4100, size: 4, opstr: "movz w0, 1" }] : command.includes("search.from=0x1000,") ? [{ addr: 4096, size: 4, opstr: "mov x0, x1" }, { addr: 4100, size: 4, opstr: "movz w0, 1" }] : [] });
      `);

      const first = await client.execute("search_instructions", {
        mnemonic: "mov",
        mode: "regex",
        limit: 1,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;
      expect(first.value.result).toMatchObject({
        matches: [{ address: "0x1000", mnemonic: "mov" }],
        truncated: true,
        budget: { max_instructions: 1 },
      });
      const firstResult = first.value.result as {
        next_cursor?: unknown;
      };
      const resumed =
        typeof firstResult.next_cursor === "string"
          ? firstResult.next_cursor
          : undefined;
      expect(resumed).toMatch(/^[0-9a-f]{64}:0x1004$/u);
      const second = await client.execute("search_instructions", {
        mnemonic: "mov",
        mode: "regex",
        limit: 1,
        cursor: resumed ?? "",
      });
      expect(second.ok).toBe(true);
      if (!second.ok) throw second.error;
      expect(second.value.result).toMatchObject({
        matches: [{ address: "0x1004", mnemonic: "movz" }],
        truncated: false,
        complete: true,
        next_cursor: null,
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x3000,search.maxhits=2",
        "/amj @e:search.in=io.maps,search.flags=false,search.from=0x1004,search.to=0x3000,search.maxhits=2",
      ]);

      const mismatched = await client.execute("search_instructions", {
        mnemonic: "nop",
        mode: "regex",
        limit: 1,
        cursor: resumed ?? "",
      });
      expect(mismatched.ok).toBe(false);
      if (!mismatched.ok)
        expect(mismatched.error.userMessage).toContain(
          "does not match this search",
        );

      const refused = await client.execute("search_instructions", {
        mnemonic: "mov",
        cursor: "not-an-address",
      });
      expect(refused.ok).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a byte-search cursor bound to another query or target",
    async () => {
      const { client } = await startLoggedFakeClient(`
        if (command === "aaa") res = "";
        else if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 8192, perm: "-r-x" }]);
        else if (command === "iSj") res = JSON.stringify([{ name: ".text", vaddr: 4096, vsize: 8192, paddr: 1024 }]);
        else if (command === "omj") res = JSON.stringify([]);
        else if (command.startsWith("/xj")) {
          const from = Number.parseInt(command.match(/search.from=0x([0-9a-f]+)/u)[1], 16);
          res = JSON.stringify([
            ...(from <= 4096 ? [{ addr: 4096, type: "hexpair", data: "68656c6c6f" }] : []),
            ...(from <= 4100 ? [{ addr: 4100, type: "hexpair", data: "68656c6c6f" }] : []),
          ]);
        }
        else res = "";
      `);
      const first = await client.execute("search_bytes", {
        pattern: "68656c6c6f",
        limit: 1,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;
      const firstResult = first.value.result as {
        next_cursor?: unknown;
        complete?: unknown;
      };
      const cursor =
        typeof firstResult.next_cursor === "string"
          ? firstResult.next_cursor
          : undefined;
      expect(firstResult.complete).toBe(false);
      expect(cursor).toMatch(/^[0-9a-f]{64}:0x100[0-9a-f]+$/u);

      const differentPattern = await client.execute("search_bytes", {
        pattern: "9090",
        limit: 1,
        cursor: cursor ?? "",
      });
      expect(differentPattern.ok).toBe(false);
      if (!differentPattern.ok)
        expect(differentPattern.error.userMessage).toContain(
          "does not match this search",
        );

      const differentTarget = await client.execute("search_bytes", {
        pattern: "68656c6c6f",
        limit: 1,
        start: "0x1001",
        cursor: cursor ?? "",
      });
      expect(differentTarget.ok).toBe(false);
      if (!differentTarget.ok)
        expect(differentTarget.error.userMessage).toContain(
          "does not match this search",
        );

      const malformed = await client.execute("search_bytes", {
        pattern: "68656c6c6f",
        limit: 1,
        cursor: "0x1005",
      });
      expect(malformed.ok).toBe(false);
      if (!malformed.ok)
        expect(malformed.error.userMessage).toContain(
          "does not match this search",
        );
    },
  );

  it.skipIf(process.platform === "win32")(
    "honors an instruction search window narrower than the program",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 8192, perm: "-r-x" }]);
        else if (command.startsWith("/amj")) {
          const from = Number.parseInt(command.match(/search.from=0x([0-9a-f]+)/u)[1], 16);
          const to = Number.parseInt(command.match(/search.to=0x([0-9a-f]+)/u)[1], 16);
          res = from <= 4096 && 4096 < to ? JSON.stringify({ cmd: "/atj", arg: "mov", result: [{ addr: 4096, size: 4, opstr: "mov x0, x1" }] }) : JSON.stringify({ cmd: "/atj", arg: "mov", result: [] });
        }
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
        start: "0x1000",
        end: "0x10ff",
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x1000", mnemonic: "mov" }],
        searched: {
          scope: "range",
          ranges: [{ start: "0x1000", end: "0x10ff" }],
        },
        complete: true,
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x1100,search.maxhits=1001",
      ]);

      const outside = await client.execute("search_instructions", {
        mnemonic: "mov",
        start: "0x4000",
        end: "0x40ff",
      });
      expect(outside.ok).toBe(true);
      if (!outside.ok) throw outside.error;
      expect(outside.value.result).toMatchObject({
        matches: [],
        searched: {
          scope: "range",
          ranges: [{ start: "0x4000", end: "0x40ff" }],
        },
        complete: true,
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "admits a one-match page whose examined rows exceed the match limit",
    async () => {
      const { client } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: [{ addr: 4096, size: 4, opstr: "mov x0, x1" }, { addr: 4100, size: 4, opstr: "mov x1, x2" }] });
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
        limit: 1,
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x1000", mnemonic: "mov" }],
        truncated: true,
        complete: false,
        next_cursor: expect.stringMatching(/^[0-9a-f]{64}:0x1004$/u),
        searched: { instructions: 2 },
        budget: { max_instructions: 1 },
      });
      expect(
        instructionSearchResultSchema.safeParse(searched.value.result).success,
      ).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "splits a range across io maps so the hit cap stays per map",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 12288, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 12288, to: 16383, name: "map.high" }, { from: 4096, to: 8191, name: "map.low" }]);
        else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x3000,") ? [{ addr: 14336, size: 4, opstr: "mov x0, x1" }, { addr: 15360, size: 4, opstr: "mov x0, x1" }] : command.includes("search.from=0x1000,") ? [{ addr: 6144, size: 4, opstr: "mov x0, x1" }] : [] });
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
        limit: 1,
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x1800", mnemonic: "mov" }],
        truncated: true,
        next_cursor: expect.stringMatching(/^[0-9a-f]{64}:0x3800$/u),
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=2",
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x2000,search.to=0x3000,search.maxhits=2",
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x3000,search.to=0x4000,search.maxhits=2",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports an unmapped gap in an instruction search as skipped",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 12288, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 8191, name: "map.low" }, { from: 12288, to: 16383, name: "map.high" }]);
        else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x3000,") ? [{ addr: 12288, size: 4, opstr: "mov x0, x1" }] : [] });
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x3000", mnemonic: "mov" }],
        searched: {
          ranges: [
            { start: "0x1000", end: "0x1fff" },
            { start: "0x3000", end: "0x3fff" },
          ],
          skipped: [{ segment: "LOAD0", reason: "not_loaded" }],
        },
        complete: true,
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")).length,
      ).toBe(3);
    },
  );
  it.skipIf(process.platform === "win32")(
    "counts only exact mnemonic matches toward the page limit",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x1000,") ? [{ addr: 4096, size: 4, opstr: "movzx eax, al" }, { addr: 4100, size: 4, opstr: "movsx eax, al" }] : [{ addr: 4104, size: 4, opstr: "mov eax, ebx" }] });
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
        limit: 1,
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [
          {
            address: "0x1008",
            mnemonic: "mov",
            operands: ["eax, ebx"],
            bytes: "d50323bf",
          },
        ],
        truncated: false,
        next_cursor: null,
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=2",
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1008,search.to=0x2000,search.maxhits=2",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "honors regex mode and case folding on mnemonic matches",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: [{ addr: 4096, size: 4, opstr: "movzx eax, al" }, { addr: 4100, size: 4, opstr: "MOV eax, ebx" }, { addr: 4120, size: 4, opstr: "mov eax, ebx" }] });
      `);

      const regex = await client.execute("search_instructions", {
        mnemonic: "^mov$",
        mode: "regex",
        limit: 10,
      });
      expect(regex.ok).toBe(true);
      if (!regex.ok) throw regex.error;
      expect(
        (regex.value.result as { matches: { address: string }[] }).matches.map(
          ({ address }) => address,
        ),
      ).toEqual(["0x1004", "0x1018"]);

      const folded = await client.execute("search_instructions", {
        mnemonic: "MOV",
        limit: 10,
      });
      expect(folded.ok).toBe(true);
      if (!folded.ok) throw folded.error;
      expect(
        (folded.value.result as { matches: { address: string }[] }).matches.map(
          ({ address }) => address,
        ),
      ).toEqual(["0x1004", "0x1018"]);

      const sensitive = await client.execute("search_instructions", {
        mnemonic: "MOVX",
        case_sensitive: true,
        limit: 10,
      });
      expect(sensitive.ok).toBe(true);
      if (!sensitive.ok) throw sensitive.error;
      expect(
        (sensitive.value.result as { matches: unknown[] }).matches,
      ).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a regex mnemonic out of dispatched engine command text",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.includes("/amj") || command.includes("/atj")) res = JSON.stringify({ cmd: "/atj", arg: "", result: [{ addr: 4096, size: 4, opstr: "mov x0, x1" }] });
      `);

      const injected = await client.execute("search_instructions", {
        mnemonic: "mov; f",
        mode: "regex",
        limit: 10,
      });
      expect(injected.ok).toBe(true);
      if (!injected.ok) throw injected.error;
      const dispatched = (await commands()).filter(
        (one) => one.startsWith("/amj") || one.includes("/atj"),
      );
      expect(dispatched.length).toBeGreaterThan(0);
      for (const one of dispatched) {
        expect(one).not.toContain("mov; f");
        expect(one).not.toContain("; f");
      }

      const alternated = await client.execute("search_instructions", {
        mnemonic: "mov|nop",
        mode: "regex",
        limit: 10,
      });
      expect(alternated.ok).toBe(true);
      if (alternated.ok)
        expect(
          (alternated.value.result as { matches: unknown[] }).matches,
        ).toEqual([
          expect.objectContaining({ address: "0x1000", mnemonic: "mov" }),
        ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps scanning overlapping maps that can hold lower instruction matches",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 10240, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 8192, to: 14335, name: "map.narrow" }, { from: 4096, to: 12287, name: "map.broad" }]);
        else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x1000,search.to=0x2000,") ? [] : command.includes("search.from=0x2000,") ? [{ addr: 8193, size: 4, opstr: "mov x1, x2" }, { addr: 8448, size: 4, opstr: "mov x0, x1" }] : [] });
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
        limit: 1,
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x2001", mnemonic: "mov" }],
        truncated: true,
        next_cursor: expect.stringMatching(/^[0-9a-f]{64}:0x2100$/u),
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=2",
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x2000,search.to=0x3000,search.maxhits=2",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "spends a crossing window's hit cap inside one map visit",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 768, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4352, to: 4607, name: "map.created-first" }, { from: 4096, to: 4863, name: "map.created-last" }]);
        else if (command.startsWith("/amj")) res = JSON.stringify({ cmd: "/atj", arg: "mov", result: command.includes("search.from=0x1000,search.to=0x1100,") ? [{ addr: 4096, size: 4, opstr: "mov x0, x1" }] : command.includes("search.from=0x1100,") ? [{ addr: 4432, size: 4, opstr: "mov x1, x2" }, { addr: 4480, size: 4, opstr: "mov x1, x2" }] : [] });
      `);

      const searched = await client.execute("search_instructions", {
        mnemonic: "mov",
        limit: 1,
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x1000", mnemonic: "mov" }],
        truncated: true,
        next_cursor: expect.stringMatching(/^[0-9a-f]{64}:0x1150$/u),
      });
      expect(
        (await commands()).filter((one) => one.startsWith("/amj")),
      ).toEqual([
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x1100,search.maxhits=2",
        "/amj mov @e:search.in=io.maps,search.flags=false,search.from=0x1100,search.to=0x1200,search.maxhits=2",
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "searches radare2's IO maps when the format reports no usable segment",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "GNU_STACK", vaddr: 0, vsize: 0, perm: "-rw-" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 0, to: 2047, name: "" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify([{ addr: 0x100, type: "hexpair", data: "68656c6c6f" }]);
      `);

      const searched = await client.execute("search_bytes", {
        pattern: "68656c6c6f",
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x100", segment: "io-map" }],
        searched: {
          blocks: [
            { segment: "io-map", start: "0x0", end: "0x7ff", bytes: 2048 },
          ],
          bytes: 2048,
        },
        complete: true,
      });
      expect((await commands()).filter((one) => one.startsWith("/xj"))).toEqual(
        [
          "/xj 68656c6c6f @e:search.in=io.maps,search.flags=false,search.from=0x0,search.to=0x804,search.maxhits=1001",
        ],
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "excludes unmapped gaps from byte-search coverage",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 12288, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 8191, name: "fmap.A" }, { from: 12288, to: 16383, name: "fmap.B" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify(command.includes("search.from=0x1000,") ? [{ addr: 4096 }] : command.includes("search.from=0x3000,") ? [{ addr: 12288 }] : []);
      `);

      const searched = await client.execute("search_bytes", { pattern: "90" });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [
          { address: "0x1000", segment: "LOAD0" },
          { address: "0x3000", segment: "LOAD0" },
        ],
        searched: {
          blocks: [
            { segment: "LOAD0", start: "0x1000", end: "0x1fff", bytes: 4096 },
            { segment: "LOAD0", start: "0x3000", end: "0x3fff", bytes: 4096 },
          ],
          bytes: 8192,
        },
        complete: true,
        next_cursor: null,
      });
      expect((await commands()).filter((one) => one.startsWith("/xj"))).toEqual(
        [
          "/xj 90 @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=1001",
          "/xj 90 @e:search.in=io.maps,search.flags=false,search.from=0x3000,search.to=0x4000,search.maxhits=1001",
        ],
      );
    },
  );
  it.skipIf(process.platform === "win32")(
    "keeps searching an outer map after a nested inner map ends",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 16384, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 20479, name: "outer" }, { from: 8192, to: 8447, name: "inner.one" }, { from: 12288, to: 12543, name: "inner.two" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify(command.includes("search.from=0x3100,") ? [{ addr: 12544 }] : []);
      `);

      const searched = await client.execute("search_bytes", { pattern: "90" });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x3100", segment: "LOAD0" }],
        complete: true,
      });
    },
  );
  it.skipIf(process.platform === "win32")(
    "refuses a byte search past the match ceiling without an oversized reply",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        // The bound lets 1000 hits through; one more distinct address
        // arrives in the second batch and crosses the ceiling.
        if (command.startsWith("/xj")) {
          const from = Number.parseInt(
            command.match(/search.from=0x([0-9a-f]+)/)[1],
            16,
          );
          res = JSON.stringify(Array.from({ length: 1001 }, (_, index) => ({ addr: from + index * 2 })));
        }
      `);
      const searched = await client.execute("search_bytes", {
        pattern: "90",
      });
      expect(searched.ok).toBe(false);
      if (searched.ok) throw new Error("expected the search to be refused");
      expect(searched.error.message).toContain("narrow the pattern");
      expect((await commands()).filter((one) => one.startsWith("/xj"))).toEqual(
        [
          "/xj 90 @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x2000,search.maxhits=1001",
        ],
      );
    },
  );
  it.skipIf(process.platform === "win32")(
    "pages a dense byte search at the caller's limit instead of failing",
    async () => {
      const { client } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("/xj")) res = JSON.stringify(Array.from({ length: 1001 }, (_, index) => ({ addr: 4096 + index })));
      `);
      const first = await client.execute("search_bytes", {
        pattern: "90",
        limit: 1,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;
      const page = first.value.result as {
        matches: { address: string }[];
        complete: boolean;
        next_cursor: string | null;
        searched: { bytes: number; blocks: { bytes: number }[] };
      };
      expect(page.matches).toHaveLength(1);
      expect(page.matches[0]?.address).toBe("0x1000");
      expect(page.complete).toBe(false);
      expect(page.next_cursor).toMatch(/^[0-9a-f]{64}:0x1001$/u);
      expect(page.searched.bytes).toBe(
        page.searched.blocks.reduce((sum, block) => sum + block.bytes, 0),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports only the ranges this byte-search page actually examined",
    async () => {
      const { client } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 4096, perm: "-r-x" }, { name: "LOAD1", vaddr: 12288, vsize: 4096, perm: "-r--" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 8191, name: "fmap.LOAD0" }, { from: 12288, to: 16383, name: "fmap.LOAD1" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify(command.includes("search.from=0x1000,") ? [{ addr: 4096 }, { addr: 4097 }] : [{ addr: 12288 }]);
      `);
      const first = await client.execute("search_bytes", {
        pattern: "90",
        limit: 1,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;
      const page = first.value.result as {
        matches: { address: string }[];
        complete: boolean;
        searched: {
          bytes: number;
          blocks: { segment: string; start: string; end: string }[];
        };
      };
      expect(page.matches).toEqual([
        {
          address: "0x1000",
          segment: "LOAD0",
          file_offset: null,
          procedure: null,
        },
      ]);
      expect(page.complete).toBe(false);
      expect(page.searched.blocks).toEqual([
        { segment: "LOAD0", start: "0x1000", end: "0x1001", bytes: 2 },
      ]);
      expect(page.searched.bytes).toBe(2);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not repeat a boundary match already returned before the cursor",
    async () => {
      const { client } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 12288, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4099, to: 16383, name: "fmap.B" }, { from: 4096, to: 4098, name: "fmap.A" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify([]);
        else if (command.startsWith("pxj")) {
          const at = Number.parseInt(command.split("@ ")[1], 16);
          res = JSON.stringify(at === 4096 ? [144, 144, 144, 144, 144, 144] : [144, 144, 144, 144, 144, 144]);
        }
      `);
      const first = await client.execute("search_bytes", {
        pattern: "90909090",
        limit: 1,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;
      const page = first.value.result as {
        matches: { address: string }[];
        complete: boolean;
        next_cursor: string | null;
      };
      expect(page.matches.map(({ address }) => address)).toEqual(["0x1000"]);
      expect(page.next_cursor).toMatch(/^[0-9a-f]{64}:0x[0-9a-f]+$/u);
      expect(page.complete).toBe(false);
      const second = await client.execute("search_bytes", {
        pattern: "90909090",
        limit: 1,
        cursor: page.next_cursor ?? "",
      });
      expect(second.ok).toBe(true);
      if (!second.ok) throw second.error;
      const nextPage = second.value.result as {
        matches: { address: string }[];
        complete: boolean;
        next_cursor: string | null;
      };
      expect(nextPage.matches.map(({ address }) => address)).not.toContain(
        "0x1000",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "pages a crossing boundary match before ordinary matches that fill the cap",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 8192, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4096, to: 4351, name: "fmap.A" }, { from: 4352, to: 12287, name: "fmap.B" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify(command.includes("search.from=0x1000,") ? [] : command.includes("search.from=0x1100,") ? [{ addr: 4352 }, { addr: 4353 }] : []);
        else if (command.startsWith("pxj")) res = JSON.stringify([144, 144, 144, 144, 0, 0]);
      `);

      const first = await client.execute("search_bytes", {
        pattern: "90909090",
        limit: 1,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;
      expect(first.value.result).toMatchObject({
        matches: [{ address: "0x10fd", segment: "LOAD0" }],
        complete: false,
        next_cursor: expect.stringMatching(/^[0-9a-f]{64}:0x1100$/u),
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "finds a byte match that straddles an io map boundary regardless of map order",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 12288, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4224, to: 16383, name: "fmap.B" }, { from: 4096, to: 4223, name: "fmap.A" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify([]);
        // 0x107d, 0x107e are untouched; the pattern starts at 0x107f and reads
        // three bytes into map B.
        else if (command.startsWith("pxj")) res = JSON.stringify([0, 0, 144, 144, 144, 144]);
      `);

      const searched = await client.execute("search_bytes", {
        pattern: "90909090",
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x107f", segment: "LOAD0" }],
        searched: {
          blocks: [
            { segment: "LOAD0", start: "0x1000", end: "0x107f", bytes: 128 },
            { segment: "LOAD0", start: "0x1080", end: "0x3fff", bytes: 12160 },
          ],
          bytes: 12288,
        },
        complete: true,
        next_cursor: null,
      });
      const sent = await commands();
      expect(sent.filter((one) => one.startsWith("/xj"))).toEqual([
        "/xj 90909090 @e:search.in=io.maps,search.flags=false,search.from=0x1000,search.to=0x1083,search.maxhits=1001",
        "/xj 90909090 @e:search.in=io.maps,search.flags=false,search.from=0x1080,search.to=0x4003,search.maxhits=1001",
      ]);
      expect(sent.filter((one) => one.startsWith("pxj"))).toEqual([
        "pxj 6 @ 0x107d",
      ]);
    },
  );
  it.skipIf(process.platform === "win32")(
    "keeps a byte match that crosses a shorter middle piece",
    async () => {
      const { client, commands } = await startLoggedFakeClient(
        `${defaultRespond}
        if (command === "iSSj") res = JSON.stringify([{ name: "LOAD0", vaddr: 4096, vsize: 8192, perm: "-r-x" }]);
        else if (command === "omj") res = JSON.stringify([{ from: 4099, to: 8191, name: "fmap.C" }, { from: 4098, to: 4098, name: "fmap.B" }, { from: 4096, to: 4097, name: "fmap.A" }]);
        else if (command.startsWith("/xj")) res = JSON.stringify(command.includes("search.from=0x1000,") ? [{ addr: 4097 }] : []);
        else if (command.startsWith("pxj")) {
          const count = Number(command.split(" ")[1]);
          const at = Number.parseInt(command.split("@ ")[1], 16);
          const bytes = at === 4096 ? [170, 144, 144, 144] : [144, 144, 170, 0, 0];
          res = JSON.stringify(bytes.slice(0, count));
        }
      `,
      );

      const searched = await client.execute("search_bytes", {
        pattern: "909090",
      });
      expect(searched.ok).toBe(true);
      if (!searched.ok) throw searched.error;
      expect(searched.value.result).toMatchObject({
        matches: [{ address: "0x1001", segment: "LOAD0" }],
        complete: true,
        next_cursor: null,
      });
      const sent = await commands();
      expect(sent.filter((one) => one.startsWith("pxj"))).toEqual([
        "pxj 4 @ 0x1000",
        "pxj 3 @ 0x1002",
      ]);
    },
  );
  it.skipIf(process.platform === "win32")(
    "refuses a byte search that reports a hit outside the searched io maps",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command.startsWith("/xj")) res = JSON.stringify([{ addr: 4096 }, { addr: 36864 }]);
      `);

      const searched = await client.execute("search_bytes", {
        pattern: "90",
      });
      expect(searched).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisOutputError",
          message: expect.stringContaining(
            "1 hit(s) outside the searched io maps, the first at 0x9000",
          ),
          diagnostics: { stray_hits: 1 },
        },
      });
    },
  );
  it.skipIf(process.platform === "win32")(
    "keeps the lost-edit notice when a byte search map inventory fails",
    async () => {
      const root = await createTestTempDirectory("rea-r2-byteloss-");
      const dead = join(root, "dead");
      const { client, commands } = await startLoggedFakeClient(
        `
        ${defaultRespond}
        if (command.startsWith("CC.")) {
          setTimeout(() => {
            require("node:fs").writeFileSync(${JSON.stringify(dead)}, "1");
          }, 20);
        }
        // The engine dies before the map inventory replies: the omj wait
        // hangs until the exit lands, so the provider sees the process die
        // in flight instead of reading a malformed frame.
        if (command === "omj") {
          setTimeout(() => process.exit(0), 30);
          continue;
        }
      `,
        `if (
        !process.argv.includes("-version") &&
        !require("node:fs").existsSync(${JSON.stringify(dead)})) {
        require("node:fs").writeFileSync(${JSON.stringify(dead)}, "");
      }`,
      );
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      expect(annotated.ok).toBe(true);
      await waitFor(async () => {
        expect(await readFile(dead, "utf8")).toBe("1");
      });
      const searched = await client.execute("search_bytes", {
        pattern: "90",
      });
      expect(searched.ok).toBe(false);
      if (searched.ok) return;
      expect(searched.error.message).toContain("unsaved edits");
      expect(
        (await commands()).some((command) => command.startsWith("/xj")),
      ).toBe(false);
    },
  );
  it.skipIf(process.platform === "win32")(
    "refuses a search that has no mapped range to bind to",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "iSSj" || command === "iSj" || command === "omj")
          res = "[]";
      `);

      const searched = await client.execute("search_bytes", { pattern: "90" });
      expect(searched.ok).toBe(false);
      if (searched.ok) throw new Error("expected the search to be refused");
      expect(searched.error._tag).toBe("AnalysisOutputError");
      expect(searched.error.message).toContain("no mapped range");
      expect((await commands()).some((one) => one.startsWith("/xj"))).toBe(
        false,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports the unsaved edits a transition would release, until the session that holds them is gone",
    async () => {
      const client = await startFakeClient(`
        if (command.startsWith("/xj")) process.exit(1);
        ${defaultRespond}
      `);
      expect(client.unsavedCloseReport?.()).toBeNull();
      const named = await client.execute("set_address_name", {
        address: "0x1000",
        name: "renamed",
      });
      expect(named.ok).toBe(true);
      expect(client.unsavedCloseReport?.()).toEqual({
        session_edits: {
          status: "discarded",
          scope: "session-analysis-database",
          edits: ["annotation"],
        },
      });
      expect((await client.execute("search_bytes", { pattern: "90" })).ok).toBe(
        false,
      );
      expect(client.unsavedCloseReport?.()).toBeNull();
      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  const unsavedAnnotation = {
    session_edits: {
      status: "discarded",
      scope: "session-analysis-database",
      edits: ["annotation"],
    },
  };

  it.skipIf(process.platform === "win32")(
    "reports a flag that landed before a later flag in the batch was rejected",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        if (command === "f second @ 0x2000") error = true;
      `);
      const written = await client.execute("set_addresses_names", {
        names: { first: "0x1000", second: "0x2000" },
      });
      expect(written.ok).toBe(false);
      expect(client.unsavedCloseReport?.()).toEqual(unsavedAnnotation);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not report an edit for a write radare2 rejected",
    async () => {
      const client = await startFakeClient(`
        ${defaultRespond}
        // The entry address of a function renames it; both write forms are
        // rejected here.
        if (command.startsWith("f ") || command.startsWith("afn "))
          error = true;
      `);
      const written = await client.execute("set_address_name", {
        address: "0x1000",
        name: "renamed",
      });
      expect(written.ok).toBe(false);
      expect(client.unsavedCloseReport?.()).toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "retires the session that holds a landed signature when the rename exits",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("afn ")) process.exit(1);
      `);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        signature: "int main(void)",
        name: "renamed",
      });
      expect(annotated.ok).toBe(false);
      if (!annotated.ok)
        expect(annotated.error.message).toContain("process exited");
      expect(client.unsavedCloseReport?.()).toBeNull();
      const log = await commands();
      const signatureAt = log.findIndex((one) => one.startsWith("afs "));
      const renameAt = log.findIndex((one) => one.startsWith("afn "));
      expect(signatureAt).toBeGreaterThanOrEqual(0);
      expect(renameAt).toBeGreaterThan(signatureAt);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a rename that landed before the comment read-back failed",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("CC.")) res = "a different comment";
      `);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        name: "renamed",
        comment: "kept",
      });
      expect(annotated.ok).toBe(false);
      if (!annotated.ok)
        expect(annotated.error.message).toContain(
          "The comment write did not round-trip",
        );
      expect(client.unsavedCloseReport?.()).toBeNull();
      expect(
        (await commands()).filter((one) => one.startsWith("afn ")),
      ).toEqual(["afn renamed @ 0x1000", "afn main @ 0x1000"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "clears an entry comment when the annotation text is empty",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("CCu base64:")) {
          state.comment = Buffer.from(command.slice("CCu base64:".length).split(" ")[0], "base64").toString("utf8");
          res = "";
        } else if (command.startsWith("CC-")) {
          state.comment = "";
          res = "";
        }
      `);
      const seeded = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "stale note",
      });
      expect(seeded.ok).toBe(true);
      const cleared = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "",
      });
      expect(cleared.ok).toBe(true);
      if (cleared.ok) {
        const value = cleared.value.result as unknown as {
          annotations: { comment: string | null };
          dossier: { comments: { text: string }[] };
        };
        expect(value.annotations.comment).toBeNull();
        expect(value.dossier.comments).toEqual([]);
      }
      const log = await commands();
      expect(log).toContain("CC- @ 0x1000");
      const clearAt = log.indexOf("CC- @ 0x1000");
      const readBackAt = log.findIndex(
        (one, index) => index > clearAt && one.startsWith("CC."),
      );
      expect(readBackAt).toBeGreaterThan(clearAt);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the function name after a signature-only write",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("CCu base64:")) {
          state.comment = Buffer.from(command.slice("CCu base64:".length).split(" ")[0], "base64").toString("utf8");
          res = "";
        } else if (command.startsWith("CC-")) {
          state.comment = "";
          res = "";
        }
      `);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        signature: "int main(void)",
      });
      expect(annotated.ok).toBe(true);
      if (annotated.ok) {
        const value = annotated.value.result as unknown as {
          annotations: { name: string; signature: string };
        };
        expect(value.annotations.name).toBe("main");
        expect(value.annotations.signature).toBe("int main(void)");
      }
      expect(
        (await commands()).filter((one) => one.startsWith("afn ")),
      ).toEqual(["afn main @ 0x1000"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a signature above the parser bounds before writing anything",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command.startsWith("CCu base64:")) {
          state.comment = Buffer.from(command.slice("CCu base64:".length).split(" ")[0], "base64").toString("utf8");
          res = "";
        } else if (command.startsWith("CC-")) {
          state.comment = "";
          res = "";
        }
      `);
      const tooLong = await client.execute("annotate_native_function", {
        procedure: "main",
        signature: `int f(${Array.from({ length: 600 }, () => "int").join(", ")})`,
      });
      expect(tooLong.ok).toBe(false);
      if (!tooLong.ok) {
        expect(tooLong.error._tag).toBe("AnalysisResourceConstraintError");
        const constraint = tooLong.error as AnalysisResourceConstraintError;
        expect(constraint.limit).toMatchObject({
          control_kind: "parameter",
          parameter: "signature_max_utf16",
          effective_value: 2048,
          required_value: expect.any(Number),
        });
        expect(constraint.message).toContain(
          "Nothing in this call was applied",
        );
      }
      const tooDeep = await client.execute("annotate_native_function", {
        procedure: "main",
        signature: `int f(${Array.from({ length: 10 }, (_, index) => `int${` (`.repeat(index + 1)}`).join("")}${")".repeat(10)} a)`,
        parenthesis_max_depth: 4,
      });
      expect(tooDeep.ok).toBe(false);
      if (!tooDeep.ok) {
        expect(tooDeep.error._tag).toBe("AnalysisResourceConstraintError");
        const constraint = tooDeep.error as AnalysisResourceConstraintError;
        expect(constraint.limit).toMatchObject({
          parameter: "parenthesis_max_depth",
          effective_value: 4,
        });
      }
      expect((await commands().catch(() => "")).length).toBe(0);
      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses declarations above the parser length bound before loading a header",
    async () => {
      const { client, commands } = await startLoggedFakeClient(defaultRespond);
      const refused = await client.execute("define_native_data_types", {
        declarations: `struct big { ${Array.from(
          { length: 300 },
          (_, index) => `int f${String(index)};`,
        ).join(" ")} };`,
        declarations_max_utf16: 256,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error._tag).toBe("AnalysisResourceConstraintError");
        const constraint = refused.error as AnalysisResourceConstraintError;
        expect(constraint.limit).toMatchObject({
          parameter: "declarations_max_utf16",
          effective_value: 256,
        });
      }
      const log = await commands().catch(() => "");
      expect(log.length).toBe(0);
      expect(await client.close()).toEqual({ ok: true, value: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "takes recorded annotations with a session that a later write retired",
    async () => {
      const client = await startFakeClient(`
        if (command.startsWith("CCu base64:") && globalThis.__renamed) process.exit(1);
        if (command.startsWith("afn ")) globalThis.__renamed = true;
        ${defaultRespond}
      `);
      const renamed = await client.execute("annotate_native_function", {
        procedure: "main",
        name: "renamed",
      });
      expect(renamed.ok).toBe(true);
      expect(client.unsavedCloseReport?.()).toEqual(unsavedAnnotation);
      const annotated = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "fatal",
      });
      expect(annotated.ok).toBe(false);
      if (!annotated.ok) {
        expect(annotated.error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(annotated.error.message).toContain("process exited");
      }
      expect(client.unsavedCloseReport?.()).toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails a type load whose verification query errors instead of loading over a missing type",
    async () => {
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        if (command === "tk packet") res = "struct\\n";
        if (command.startsWith("tsj packet")) { res = ""; error = true; }
      `);
      const defined = await client.execute("define_native_data_types", {
        declarations: "struct packet { int id; };",
      });
      expect(defined.ok).toBe(false);
      if (!defined.ok)
        expect(defined.error.userMessage).toContain(
          "The analysis database already holds packet",
        );
      expect(
        (await commands()).some((command) => command.startsWith("to ")),
      ).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a header that redefines a type the database already holds",
    async () => {
      const definitions = [
        JSON.stringify({ name: "Row", format: "c value", fields: [] }),
        JSON.stringify({ name: "Row", format: "d value", fields: [] }),
        JSON.stringify({ name: "Row", format: "q value", fields: [] }),
      ];
      const enums = ["RED = 0x0", "RED = 0x1", "GREEN = 0x2"];
      const { client, commands } = await startLoggedFakeClient(`
        ${defaultRespond}
        const definitions = ${JSON.stringify(definitions)};
        const enums = ${JSON.stringify(enums)};
       state.loads = (state.loads ?? 0) + (command.startsWith("to ") ? 1 : 0);
       if (command.startsWith("tsj Row")) res = definitions[Math.min(state.loads, definitions.length - 1)];
       if (command === "te Color") res = enums[Math.min(state.loads, enums.length - 1)];
        if (command === "tk Row") res = "struct\\n";
        if (command === "tk Color") res = "enum\\n";
     `);
      const declarations =
        "struct Row { int value; }; enum Color { RED, GREEN };";
      const first = await client.execute("define_native_data_types", {
        declarations: `struct Row { char value; }; struct Keep { int id }; enum Color { RED };`,
      });
      expect(first.ok).toBe(false);
      if (!first.ok)
        expect(first.error.userMessage).toContain(
          "The analysis database already holds Row, Color",
        );

      const redefined = await client.execute("define_native_data_types", {
        declarations,
      });
      expect(redefined.ok).toBe(false);
      if (!redefined.ok)
        expect(redefined.error.userMessage).toContain(
          "The analysis database already holds Row, Color",
        );

      expect(
        (await commands()).filter((command) => command.startsWith("to ")),
      ).toHaveLength(0);
    },
  );

  it("reports a missing executable without hiding list_documents", async () => {
    const provider = new Radare2AnalysisProvider({
      REA_R2_COMMAND: "/nonexistent/rea-radare2",
    });
    expect(await provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "executable_missing",
    });
    const capabilities = provider.capabilities();
    expect(
      capabilities.find(({ operation }) => operation === "list_documents"),
    ).toMatchObject({ available: true });
    expect(
      capabilities.find(({ operation }) => operation === "list_procedures"),
    ).toMatchObject({ available: false });
  });
});
