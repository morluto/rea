#!/usr/bin/env node
import { sha256File } from "./lib/verifier-file-sha256.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";

import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireMcpToolError } from "./lib/mcp-verifier-results.mjs";
import {
  createVerifierRun,
  createVerifierPhaseRecorder,
} from "./lib/verifier-run.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import {
  finishGhidraRetainedWorkspace,
  openGhidraRetainedWorkspaceMcp,
} from "./lib/ghidra-retained-workspace.mjs";
import { ghidraCheckpointEnvironment } from "./lib/ghidra-checkpoint-environment.mjs";

if (process.platform === "win32")
  throw new Error("Ghidra database edits currently support Linux/macOS only.");
const run = createVerifierRun();
// Ghidra children use the root as HOME and TMPDIR; a plain root admits them on every host.
const workspace = await VerifierFixture.open({
  prefix: "rea-ghidra-type-edits-",
  private: false,
});
const root = workspace.path;
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const sourcePath = join(root, "fixture.c"),
  target = join(root, "type-edit-fixture");
const opaqueSourcePath = join(root, "opaque.c"),
  opaqueTarget = join(root, "opaque-fixture");
const env = ghidraCheckpointEnvironment(process.env, root);
const { TMPDIR: runtime } = env;
const commands = await createVerifierCommands();
const report = {
  verifier: "ghidra-signature-and-type-edits",
  phases: [],
  target: null,
};

const phase = createVerifierPhaseRecorder(report.phases);
async function connect(environment = {}) {
  const { raw, call, close } = await openGhidraRetainedWorkspaceMcp({
    commands,
    entrypoint,
    env: { ...env, ...environment },
    name: "rea-ghidra-type-edit-verifier",
    label: "type edit MCP connection",
  });
  return {
    raw,
    call,
    /** The refusal's single input issue and its recovery. */
    refused: async (name, args, field) => {
      const error = requireMcpToolError(await raw(name, args));
      assert.equal(error.code, "invalid_request");
      assert.deepEqual(
        error.details.issues.map((issue) => issue.path),
        [[field]],
      );
      return {
        message: error.details.issues[0].message,
        action: error.remediation.action,
      };
    },
    /** The refusal bound to the per-call length control of Ghidra's C parser. */
    overLimit: async (name, args, limit) => {
      const error = requireMcpToolError(await raw(name, args));
      assert.equal(error.code, "resource_constraint");
      assert.deepEqual(error.details.limit, {
        control_kind: "parameter",
        unit: "count",
        applies_at: "next_call",
        minimum: 16,
        ...limit,
      });
      assert.ok(error.message.includes(limit.parameter));
      assert.match(error.message, /Nothing in this call was applied/u);
    },
    /** The refusal of nesting over parenthesis_max_depth, measured over the whole text. */
    overNesting: async (name, args, required) => {
      const error = requireMcpToolError(await raw(name, args));
      assert.equal(error.code, "resource_constraint");
      const effective = args.parenthesis_max_depth ?? 8;
      assert.deepEqual(error.details.limit, {
        control_kind: "parameter",
        parameter: "parenthesis_max_depth",
        effective_value: effective,
        unit: "count",
        minimum: 1,
        maximum: 12,
        default_value: 8,
        applies_at: "next_call",
        required_value: required,
      });
      assert.match(
        error.message,
        new RegExp(`nests parentheses ${String(required)} levels deep`, "u"),
      );
    },
    close,
  };
}
// Without debug information a Mach-O symbol keeps its leading underscore,
// and the function's primary name may be another label at the entry.
const symbol = (name) => (process.platform === "darwin" ? `_${name}` : name);
const procedure = symbol("rea_session_total");
// clear receives the annotated type too; mark only passes its unannotated
// parameter on to clear, so only type discovery examines it.
const clearProcedure = symbol("rea_session_clear");
const markProcedure = symbol("rea_session_mark");
// Positive controls for the enum, union and typedef defined with session:
// mode_busy compares with BUSY, mode_switch switches on enum mode with case
// BUSY (while int_switch is a negative control switching on int), value_int
// reads union member i, and count_scale takes count_t while plain_scale takes
// its base type.
const modeProcedure = symbol("rea_mode_busy");
const modeSwitchProcedure = symbol("rea_mode_switch");
const intSwitchProcedure = symbol("rea_int_switch");
const valueProcedure = symbol("rea_value_int");
const countProcedure = symbol("rea_count_scale");
const plainProcedure = symbol("rea_plain_scale");
const sessionType = "/rea_caller_defined/session";
const sessionDeclaration =
  "struct session { int id; char name[32]; unsigned flags; double score; struct session *next; };";
const signature = "double total(const struct session *s, unsigned mask)";
const pseudocode = async (session) =>
  await session.call("procedure_pseudo_code", {
    detail: "complete",
    procedure,
  });
const typeStatus = async (session, type) =>
  (await session.call("inspect_native_data_type", { type })).status;

try {
  await mkdir(runtime);
  await writeFile(
    sourcePath,
    `struct session { int id; char name[32]; unsigned flags; double score; struct session *next; };
__attribute__((noinline)) double rea_session_total(const struct session *s, unsigned mask) {
  double total = 0;
  for (; s; s = s->next) if (s->flags & mask) total += s->score;
  return total;
}
__attribute__((noinline)) void rea_session_clear(struct session *s, unsigned mask) {
  if (s->flags & mask) s->flags = 0;
}
__attribute__((noinline)) unsigned rea_session_mark(struct session *s, unsigned mask) {
  unsigned before = s->flags;
  rea_session_clear(s, mask);
  return before;
}
__attribute__((noinline)) int rea_mode_busy(int mode) { return mode == 5; }
static volatile int rea_switch_sink;
__attribute__((noinline)) int rea_mode_switch(int mode) {
  switch (mode) {
    case 0: rea_switch_sink += 3; return 1;
    case 1: rea_switch_sink ^= 5; return 2;
    case 2: rea_switch_sink *= 7; return 3;
    case 3: rea_switch_sink -= 11; return 4;
    case 4: rea_switch_sink |= 13; return 5;
    case 5: rea_switch_sink &= 17; return 6;
    case 6: rea_switch_sink += 19; return 7;
    case 7: rea_switch_sink ^= 23; return 8;
    case 8: rea_switch_sink *= 29; return 9;
    case 9: rea_switch_sink -= 31; return 10;
    case 10: rea_switch_sink |= 37; return 11;
    case 11: rea_switch_sink &= 41; return 12;
    default: rea_switch_sink = 0; return 0;
  }
}
__attribute__((noinline)) int rea_int_switch(int mode) {
  switch (mode) {
    case 0: rea_switch_sink += 43; return 101;
    case 1: rea_switch_sink ^= 47; return 102;
    case 2: rea_switch_sink *= 53; return 103;
    case 3: rea_switch_sink -= 59; return 104;
    case 4: rea_switch_sink |= 61; return 105;
    case 5: rea_switch_sink &= 67; return 106;
    case 6: rea_switch_sink += 71; return 107;
    case 7: rea_switch_sink ^= 73; return 108;
    case 8: rea_switch_sink *= 79; return 109;
    case 9: rea_switch_sink -= 83; return 110;
    case 10: rea_switch_sink |= 89; return 111;
    case 11: rea_switch_sink &= 97; return 112;
    default: rea_switch_sink = 1; return 100;
  }
}
__attribute__((noinline)) int rea_value_int(int *value) { return *value + 1; }
__attribute__((noinline)) unsigned long rea_count_scale(unsigned long n) { return n * 3; }
__attribute__((noinline)) unsigned long rea_plain_scale(unsigned long n) { return n * 5; }
int main(void) {
  struct session one = { 1, "one", 16, 1.5, 0 };
  unsigned before = rea_session_mark(&one, 2);
  int value = 4;
  unsigned long scaled = rea_count_scale(2) + rea_plain_scale(3);
  return (int)rea_session_total(&one, 16) + (int)before + rea_mode_busy(5) +
    rea_mode_switch(5) + rea_int_switch(5) + rea_value_int(&value) + (int)scaled;
}
`,
  );
  // No debug information: Ghidra must not recover the structure on its own.
  // The macOS target is the object so the fixture needs no SDK link step.
  await commands.exec(
    "cc",
    [
      "-O1",
      "-g0",
      "-fno-inline",
      ...(process.platform === "darwin" ? ["-c"] : []),
      sourcePath,
      "-o",
      target,
    ],
    { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  // With DWARF, Ghidra imports the forward-declared struct as an empty
  // composite in the program's own archive: the type its parser fills in place.
  // An ELF object embeds its DWARF and needs no link step; Mach-O keeps it in a
  // separate dSYM, so macOS cross-compiles the object.
  await writeFile(
    opaqueSourcePath,
    "struct rea_opaque;\n__attribute__((noinline)) void *rea_keep(struct rea_opaque *o) { return o; }\n",
  );
  await commands.exec(
    "cc",
    [
      "-O1",
      "-g",
      "-c",
      ...(process.platform === "darwin"
        ? ["--target=x86_64-unknown-linux-gnu"]
        : []),
      opaqueSourcePath,
      "-o",
      opaqueTarget,
    ],
    { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const targetDigest = await sha256File(target);
  report.target = {
    sha256: targetDigest,
    source: `self-built C fixture without debug information (${process.platform === "darwin" ? "object" : "executable"}); never executed`,
    host: process.platform,
    architecture: process.arch,
  };

  let before, baseline;
  const first = await connect();
  try {
    await first.call("open_binary", { path: target, provider_id: "ghidra" });
    await phase("analysis alone recovers no structure fields", async () => {
      before = await pseudocode(first);
      baseline = await first.call("procedure_info", { procedure });
      assert.doesNotMatch(before, /->(?:flags|score|next)/u);
      assert.equal(await typeStatus(first, sessionType), "unavailable");
      return {};
    });
    await phase(
      "a refused signature applies no name, comment or prototype",
      async () => {
        const rejected = {
          procedure,
          name: "rea_must_not_apply",
          comment: "must not apply",
        };
        const undefinedType = await first.refused(
          "annotate_native_function",
          { ...rejected, signature },
          "signature",
        );
        assert.match(undefinedType.message, /does not define: session/u);
        assert.match(undefinedType.action, /define_native_data_types/u);
        const syntax = await first.refused(
          "annotate_native_function",
          { ...rejected, signature: "double total(int a" },
          "signature",
        );
        assert.match(syntax.message, /line 1, column/u);
        // The prototype's own parentheses are one level, so this reaches nine.
        await first.overNesting(
          "annotate_native_function",
          {
            ...rejected,
            signature: `int total(int a[${"(".repeat(8)}1${")".repeat(8)}])`,
          },
          9,
        );
        // The required depth is the text's deepest, not the first over the bound.
        await first.overNesting(
          "annotate_native_function",
          {
            ...rejected,
            signature: `int total(int a[(((1)))], int b[${"(".repeat(10)}1${")".repeat(10)}])`,
            parenthesis_max_depth: 3,
          },
          11,
        );
        const long = `int total(int a /* ${"x".repeat(2040)} */)`;
        await first.overLimit(
          "annotate_native_function",
          { ...rejected, signature: long },
          {
            parameter: "signature_max_utf16",
            effective_value: 2048,
            maximum: 4096,
            default_value: 2048,
            required_value: long.length,
          },
        );
        // Parentheses inside comments are not nesting, and comments cannot hide it.
        await first.overNesting(
          "annotate_native_function",
          {
            ...rejected,
            signature: `int total(int a[${"( /*)*/".repeat(8)}1${")".repeat(8)}])`,
          },
          9,
        );
        // Each is accepted by Ghidra's parser and applied differently or not at all.
        for (const [refusedSignature, reason] of [
          ["double total(int a, int a)", /repeats parameter name a/u],
          // A K&R identifier list: Ghidra types each name undefined.
          [
            "double total(s, mask)",
            /signature names parameter s without a type/u,
          ],
          [
            "double total(int (*callback)(int))",
            /function-pointer declarator at line 1, column 19/u,
          ],
          [
            "double (*total)(int a)",
            /function-pointer declarator at line 1, column 9/u,
          ],
          ["double total(int a[4])", /applied a different prototype/u],
          [
            "void total(int a) __attribute__((noreturn))",
            /__attribute__ at line 1, column 19/u,
          ],
          [
            "__declspec(noreturn) void total(int a)",
            /__declspec at line 1, column 1/u,
          ],
          [
            "static double total(int a)",
            /specifier static at line 1, column 1/u,
          ],
          ["inline double total(int a)", /specifier inline/u],
          [
            "double total(register int a)",
            /specifier register at line 1, column 14/u,
          ],
          [
            "double total(int a) { return 1; }",
            /function body at line 1, column 21/u,
          ],
          [
            "double total(int a = 3)",
            /default argument or initializer at line 1, column 20/u,
          ],
          [
            "double total(int a); int y",
            /second declaration at line 1, column 22/u,
          ],
          ['double total(int a) __asm__("g")', /__asm__ at line 1, column 21/u],
          // Ghidra stores a native-width pointer for these and ignores the rest.
          [
            "double total(int * __ptr64 a)",
            /pointer-width qualifier __ptr64 \(Ghidra stores a native-width pointer\) at line 1, column 20/u,
          ],
          ["double total(int __far * a)", /pointer qualifier __far/u],
          [
            "__forceinline double total(int a)",
            /specifier __forceinline at line 1, column 1/u,
          ],
          [
            "[[noreturn]] double total(int a)",
            /\[\[\.\.\.\]\] attribute at line 1, column 1/u,
          ],
          ["double total(enum rea_missing a)", /does not define: rea_missing/u],
          ["#pragma pack(1)\ndouble total(int a)", /directive #pragma/u],
        ]) {
          const refusal = await first.refused(
            "annotate_native_function",
            { ...rejected, signature: refusedSignature },
            "signature",
          );
          assert.match(refusal.message, reason);
        }
        assert.equal(await pseudocode(first), before);
        const info = await first.call("procedure_info", { procedure });
        assert.equal(info.name, baseline.name);
        assert.equal(info.signature, baseline.signature);
        assert.equal(info.symbol.source, baseline.symbol.source);
        // The parser's invented placeholder for the undefined tag was not stored.
        assert.equal(await typeStatus(first, sessionType), "unavailable");
        assert.equal(await typeStatus(first, "/session"), "unavailable");
        return {};
      },
    );
    await phase(
      "definitions are stored together, read back and marked caller-defined",
      async () => {
        const defined = await first.call("define_native_data_types", {
          declarations: `${sessionDeclaration}\nenum mode { IDLE, BUSY = 5 }; typedef unsigned long count_t; union value { int i; float f; };`,
        });
        assert.deepEqual(
          defined.types.map(({ id, kind, status }) => [id, kind, status]),
          [
            ["/rea_caller_defined/count_t", "typedef", "defined"],
            ["/rea_caller_defined/mode", "enum", "defined"],
            [sessionType, "struct", "defined"],
            ["/rea_caller_defined/value", "union", "defined"],
          ],
        );
        assert.deepEqual(defined.effects, {
          scope: "session-analysis-database",
          source_bytes_modified: false,
        });
        const layout = await first.call("inspect_native_data_type", {
          type: sessionType,
        });
        assert.equal(layout.source, "caller-defined");
        assert.equal(layout.size_bytes, 56);
        assert.deepEqual(
          layout.fields.map(({ name, offset_bytes }) => [name, offset_bytes]),
          [
            ["id", 0],
            ["name", 4],
            ["flags", 36],
            ["score", 40],
            ["next", 48],
          ],
        );
        assert.equal(
          (await first.call("inspect_native_data_type", { type: "/int" }))
            .source,
          "analysis-database",
        );
        const repeated = await first.call("define_native_data_types", {
          declarations: sessionDeclaration,
        });
        assert.deepEqual(
          repeated.types.map(({ status }) => status),
          ["unchanged"],
        );
        // Constructs the parser applies are proven by the stored layout.
        const applied = await first.call("define_native_data_types", {
          declarations: `/* comments are skipped */
#pragma pack(push, 1) // wire layout
struct rea_packed { char a; int b; };
#pragma /* restore */ pack(pop)
struct rea_natural { char a; int b; }; // after pop
struct rea_flexible { int n; char data[]; };
struct rea_bits { unsigned low:3; unsigned high:5; };
typedef struct rea_node { struct rea_node *next; const int v; } rea_node, *rea_node_ptr;
enum rea_flags { REA_NONE, REA_EIGHT = 8, REA_MASK = 0x35, REA_NEG = -2, REA_NEXT };
typedef struct { volatile int k; } rea_unnamed_t;`,
        });
        assert.deepEqual(
          applied.types.map(({ name, kind, size_bytes }) => [
            name,
            kind,
            size_bytes,
          ]),
          [
            ["rea_bits", "struct", 4],
            ["rea_flags", "enum", 4],
            ["rea_flexible", "struct", 4],
            ["rea_natural", "struct", 8],
            ["rea_node", "struct", 16],
            ["rea_node_ptr", "typedef", 8],
            ["rea_packed", "struct", 5],
            ["rea_unnamed_t", "struct", 4],
          ],
        );
        // Both qualifiers' lines and columns in the declarations text above.
        assert.deepEqual(applied.dropped_qualifiers, [
          { qualifier: "const", line: 8, column: 50 },
          { qualifier: "volatile", line: 10, column: 18 },
        ]);
        const inspect = (name) =>
          first.call("inspect_native_data_type", {
            type: `/rea_caller_defined/${name}`,
          });
        const packed = await inspect("rea_packed");
        assert.equal(packed.alignment_bytes, 1);
        // Ghidra's generic pointer has no pointed-to type; the dependency and
        // depth walks must skip that absent child rather than fail.
        const generic = await first.call("define_native_data_types", {
          declarations: "struct rea_generic { pointer p; int x; };",
        });
        assert.deepEqual(
          generic.types.map(({ name, size_bytes }) => [name, size_bytes]),
          [["rea_generic", 16]],
        );
        assert.deepEqual(
          (await inspect("rea_generic")).fields.map(({ name, type_id }) => [
            name,
            type_id,
          ]),
          [
            ["p", "/pointer"],
            ["x", "/int"],
          ],
        );
        // Pure qualifiers are reported; a labelled pack push and pop applies.
        const qualified = `struct rea_quals { int __w64 a; int __unaligned *b; int * __restrict c; };
#pragma pack(push, rea, 1)
struct rea_labeled { char c; int i; };
#pragma pack(pop, rea)
struct rea_after { char c; int i; };`;
        const quals = await first.call("define_native_data_types", {
          declarations: qualified,
        });
        assert.deepEqual(
          quals.types.map(({ name, size_bytes }) => [name, size_bytes]),
          [
            ["rea_after", 8],
            ["rea_labeled", 5],
            ["rea_quals", 24],
          ],
        );
        assert.deepEqual(
          quals.dropped_qualifiers,
          ["__w64", "__unaligned", "__restrict"].map((spelling) => ({
            qualifier: spelling === "__restrict" ? "restrict" : spelling,
            line: 1,
            column: qualified.indexOf(spelling) + 1,
          })),
        );
        assert.deepEqual(
          packed.fields.map(({ name, offset_bytes }) => [name, offset_bytes]),
          [
            ["a", 0],
            ["b", 1],
          ],
        );
        assert.deepEqual(
          (await inspect("rea_natural")).fields.map(
            ({ offset_bytes }) => offset_bytes,
          ),
          [0, 4],
        );
        assert.deepEqual(
          (await inspect("rea_flexible")).fields.map(
            ({ name, offset_bytes, size_bytes, type_id }) => [
              name,
              offset_bytes,
              size_bytes,
              type_id,
            ],
          ),
          [
            ["n", 0, 4, "/int"],
            ["data", 4, 0, "/char[0]"],
          ],
        );
        assert.deepEqual(
          (await inspect("rea_bits")).fields.map(
            ({ name, bit_size, bit_offset }) => [name, bit_size, bit_offset],
          ),
          [
            ["low", 3, 0],
            ["high", 5, 3],
          ],
        );
        // Values implicit numbering cannot produce, each from one literal.
        assert.deepEqual((await inspect("rea_flags")).members, [
          { name: "REA_EIGHT", value: "8" },
          { name: "REA_MASK", value: "53" },
          { name: "REA_NEG", value: "-2" },
          { name: "REA_NEXT", value: "-1" },
          { name: "REA_NONE", value: "0" },
        ]);
        assert.equal(
          (await inspect("rea_node_ptr")).referenced_type,
          "/rea_caller_defined/rea_node *",
        );
        // A // comment may end the text; Ghidra's lexer still needs a line break.
        const noted = await first.call("define_native_data_types", {
          declarations: "struct rea_noted { int x; }; // noted",
        });
        assert.deepEqual(
          noted.types.map(({ name, kind, size_bytes }) => [
            name,
            kind,
            size_bytes,
          ]),
          [["rea_noted", "struct", 4]],
        );
        const maxPack = await first.call("define_native_data_types", {
          declarations:
            "#pragma pack(2147483647)\nstruct rea_pack_max { char c; int i; };",
        });
        assert.deepEqual(
          maxPack.types.map(({ name, size_bytes }) => [name, size_bytes]),
          [["rea_pack_max", 8]],
        );
        return { types: defined.types.length + applied.types.length };
      },
    );
    await phase(
      "a conflicting or unsupported definition stores nothing",
      async () => {
        // A tag and a typedef share a Ghidra name only when they are one type.
        // A sibling in the same text must stay unstored with them.
        for (const declarations of [
          "struct rea_tag_alias { int x; }; typedef int rea_tag_alias; struct rea_tag_sibling { int y; };",
          "enum rea_enum_alias { REA_A = 1 }; typedef int rea_enum_alias; struct rea_enum_sibling { int y; };",
        ]) {
          const error = requireMcpToolError(
            await first.raw("define_native_data_types", { declarations }),
          );
          assert.equal(error.code, "invalid_request");
          assert.equal(error.retryable, false);
          assert.equal(error.recovery, undefined);
          assert.deepEqual(
            error.details?.issues?.map((issue) => ({
              path: issue.path,
              reason: issue.reason,
            })),
            [{ path: ["declarations"], reason: "invalid_value" }],
          );
          assert.equal(
            error.details?.diagnostics?.remote_code,
            "conflicting_type_definitions",
          );
          assert.deepEqual(error.details?.related_operations, [
            "define_native_data_types",
          ]);
        }
        for (const name of [
          "rea_tag_alias",
          "rea_tag_sibling",
          "rea_enum_alias",
          "rea_enum_sibling",
        ])
          assert.equal(
            await typeStatus(first, `/rea_caller_defined/${name}`),
            "unavailable",
          );
        const conflict = await first.refused(
          "define_native_data_types",
          {
            declarations:
              "struct rea_sibling { int a; }; struct session { long other; };",
          },
          "declarations",
        );
        assert.match(conflict.message, /session/u);
        assert.match(conflict.action, /does not replace/u);
        assert.equal(
          await typeStatus(first, "/rea_caller_defined/rea_sibling"),
          "unavailable",
        );
        // A different layout under an existing caller-defined name stores nothing.
        const redefined = requireMcpToolError(
          await first.raw("define_native_data_types", {
            declarations: "struct session { long changed; };",
          }),
        );
        assert.equal(redefined.code, "invalid_request");
        assert.equal(redefined.retryable, false);
        assert.equal(
          redefined.details?.diagnostics?.remote_code,
          "data_type_conflict",
        );
        assert.deepEqual(
          redefined.details?.issues?.map((issue) => ({
            path: issue.path,
            reason: issue.reason,
          })),
          [{ path: ["declarations"], reason: "invalid_value" }],
        );
        const kept = await first.call("inspect_native_data_type", {
          type: sessionType,
        });
        assert.equal(kept.size_bytes, 56);
        assert.equal(kept.fields[0].name, "id");
        assert.equal(kept.fields[0].offset_bytes, 0);
        // Integer.parseInt rejects this operand and Ghidra would keep the previous packing.
        const overflow = requireMcpToolError(
          await first.raw("define_native_data_types", {
            declarations:
              "#pragma pack(2147483648)\nstruct rea_pack_overflow { char c; int i; };",
          }),
        );
        assert.equal(overflow.code, "invalid_request");
        assert.equal(overflow.retryable, false);
        assert.equal(
          overflow.details?.diagnostics?.remote_code,
          "invalid_type_declarations",
        );
        assert.deepEqual(
          overflow.details?.issues?.map((issue) => ({
            path: issue.path,
            reason: issue.reason,
          })),
          [{ path: ["declarations"], reason: "invalid_value" }],
        );
        assert.equal(
          await typeStatus(first, "/rea_caller_defined/rea_pack_overflow"),
          "unavailable",
        );
        const builtin = await first.refused(
          "define_native_data_types",
          { declarations: "struct rea_other { int a; }; typedef long uint;" },
          "declarations",
        );
        assert.match(builtin.message, /uint \(existing \/uint\)/u);
        // Each is accepted by Ghidra's parser and dropped or stored differently.
        // A definition admits a parenthesis only as a function pointer, ret (*name)(parameters).
        const parenthesized = await first.refused(
          "define_native_data_types",
          {
            declarations: `struct rea_kept { char ${"(".repeat(10)}x${")".repeat(10)}; };`,
          },
          "declarations",
        );
        assert.match(
          parenthesized.message,
          /a parenthesis .* at line 1, column 24/u,
        );
        for (const [declarations, reason] of [
          [
            "struct rea_user { struct rea_missing *p; };",
            /rea_missing without members/u,
          ],
          // Function-pointer forms Ghidra 12.2 stores differently from the text.
          [
            "struct rea_callbacks { int (*fn)(); };",
            /an empty parameter list \(Ghidra stores \(\) as \(void\).*at line 1, column 34/u,
          ],
          [
            "struct rea_callbacks { int (__stdcall *fn)(int); };",
            /calling convention __stdcall inside a function-pointer declarator .* at line 1, column 29/u,
          ],
          [
            "struct rea_callbacks { int (*fn)(int (*inner)(int)); };",
            /a parenthesis in a function-pointer parameter list .* at line 1, column 38/u,
          ],
          [
            "struct rea_callbacks { int (*fn)(a, b); };",
            /rea_callbacks\.fn names parameter a without a type/u,
          ],
          [
            "struct rea_callbacks { int (*fn)(int fd, int fd); };",
            /the function pointer rea_callbacks\.fn repeats parameter name fd/u,
          ],
          [
            "typedef int (*rea_callback)(long value, char value);",
            /the function pointer rea_callback\.target repeats parameter name value/u,
          ],
          [
            "struct rea_callbacks { _Noreturn void (*fn)(int); };",
            /_Noreturn \(Ghidra does not store it on a function-pointer type\) at line 1, column 24/u,
          ],
          [
            "typedef int rea_function(int);",
            /a parenthesis that does not open a function pointer .* at line 1, column 25/u,
          ],
          [
            "struct rea_nested { struct { int a; } inner; };",
            /unnamed or undeclared type/u,
          ],
          ["struct rea_broken { int a;", /C parser rejected declarations/u],
          [
            "int rea_variable;",
            /not a struct, union, enum or typedef definition \(int\) at line 1, column 1/u,
          ],
          [
            "struct rea_kept { int a; };\nint rea_tail = 5;",
            /\(int\) at line 2, column 1/u,
          ],
          [
            "struct rea_kept { int a; } rea_instance;",
            /variable or declarator \(rea_instance\) after the definition of rea_kept at line 1, column 28/u,
          ],
          [
            "struct rea_kept { int a; } *rea_pointer;",
            /variable or declarator \(\*\) after the definition of rea_kept/u,
          ],
          [
            "static struct rea_kept { int a; } rea_static;",
            /specifier static at line 1, column 1/u,
          ],
          ["extern struct rea_kept rea_extern;", /specifier extern/u],
          ["struct rea_kept rea_plain;", /variable declaration \(rea_plain\)/u],
          [
            "struct rea_kept { char a; int b; } __attribute__((packed));",
            /__attribute__ \(use #pragma pack for packing\) at line 1, column 36/u,
          ],
          [
            "struct __attribute__((packed)) rea_kept { char a; int b; };",
            /__attribute__/u,
          ],
          [
            "struct rea_kept { char a; int b __attribute__((aligned(16))); };",
            /__attribute__/u,
          ],
          [
            "struct rea_kept { char a; _Alignas(16) int b; };",
            /_Alignas .* at line 1, column 27/u,
          ],
          [
            "struct rea_kept { char a; __declspec(align(16)) int b; };",
            /__declspec/u,
          ],
          ["struct rea_kept { char a; } __packed;", /__packed/u],
          ["__extension__ struct rea_kept { int a; };", /__extension__/u],
          [
            "#pragma once\nstruct rea_kept { int a; };",
            /directive #pragma \(only #pragma pack is applied\) at line 1, column 1/u,
          ],
          ['#line 5 "x.h"\nstruct rea_kept { int a; };', /directive #line/u],
          [
            "#pragma pack(1) /* a\r\nb */\nstruct rea_kept { int a; };",
            /block comment that continues a directive onto another line at line 1, column 17/u,
          ],
          [
            "#pragma pack(push, (1))\nstruct rea_kept { int a; };",
            /#pragma pack with operands Ghidra ignores or reads differently/u,
          ],
          ["enum { REA_A, REA_B };", /unnamed enum/u],
          ["typedef enum { REA_A } rea_enum_t;", /unnamed enum/u],
          // The audit of C.jj tokens Ghidra consumes without applying.
          [
            "struct rea_kept { int * __ptr32 p; };",
            /pointer-width qualifier __ptr32/u,
          ],
          [
            "struct rea_kept { int x; } packed;",
            /attribute or extension packed/u,
          ],
          [
            "struct [[deprecated]] rea_kept { int a; };",
            /\[\[\.\.\.\]\] attribute at line 1, column 8/u,
          ],
          [
            "@interface Foo\n@end\nstruct rea_kept { int a; };",
            /Objective-C @ directive \(Ghidra skips its text\) at line 1, column 1/u,
          ],
          [
            "__pragma(pack(1)) struct rea_kept { char c; int i; };",
            /pragma operator __pragma \(write #pragma pack instead\)/u,
          ],
          [
            "_Static_assert(1); struct rea_kept { int a; };",
            /static assertion _Static_assert/u,
          ],
          [
            "struct __readableTo(x) rea_kept { int a; };",
            /attribute or extension __readableTo/u,
          ],
          ["struct rea_kept { char c; \\\n int i; };", /backslash/u],
          ...[
            "#pragma pack(0x1)",
            "#pragma pack(010)",
            "#pragma pack(show)",
            "#pragma pack(pop, 1)",
          ].map((pragma) => [
            `${pragma}\nstruct rea_kept { char c; int i; };`,
            /#pragma pack with operands Ghidra ignores or reads differently \(.*\) at line 1, column 1/u,
          ]),
          [
            "# pragma pack(1)\nstruct rea_kept { char c; int i; };",
            /# separated from its directive name/u,
          ],
          // Enum values, array sizes and bit-field widths are one plain literal.
          [
            "enum rea_bad { FIRST = 1, MASK = FIRST << 4 };",
            /the constant expression token FIRST .*write the computed value.* at line 1, column 34/u,
          ],
          ...[
            ["struct rea_kept { char a[sizeof(int)]; };", "sizeof"],
            ["struct rea_kept { char a[(char)300]; };", "\\("],
            ["enum rea_bad { A = 65536 * 65536 };", "\\*"],
            ["enum rea_bad { A = 0b11 };", "0b11"],
            ["enum rea_bad { A = 1.5 };", "\\."],
            ["enum rea_bad { A = 1 ? 2 : 3 };", "\\?"],
            ["enum rea_bad { A = ~0U >> 1 };", "~"],
            ["enum rea_bad { A = 1 < 2 };", "<"],
            ["enum rea_bad { A = 16u };", "16u"],
            ["enum rea_bad { A = 07 };", "07"],
            ["struct rea_kept { unsigned a : 1 << 4; };", "<"],
          ].map(([declarations, token]) => [
            declarations,
            new RegExp(`the constant expression token ${token} `, "u"),
          ]),
          [
            "enum rea_bad { A = 0x80000000 };",
            /literal 0x80000000, outside int/u,
          ],
          [
            "enum rea_bad { A = 2147483647, B };",
            /enumerator B, whose implicit value leaves int/u,
          ],
          // Ghidra ignores a bare push, so pop would restore nothing.
          ...[
            "#pragma pack(push)\n#pragma pack(1)\nstruct rea_kept { char c; int i; };\n#pragma pack(pop)",
            "#pragma pack(pop)\nstruct rea_kept { char c; int i; };",
          ].map((declarations) => [
            declarations,
            /#pragma pack with operands Ghidra ignores or reads differently \(.*\) at line 1, column 1/u,
          ]),
          [
            "#pragma pack(push, rea, 1)\n#pragma pack(pop)\nstruct rea_kept { char c; int i; };",
            /#pragma pack with operands .* at line 2, column 1/u,
          ],
          // Ghidra invents an empty enum for an undefined tag.
          [
            "struct rea_user2 { enum rea_missing_e m; };",
            /enum rea_missing_e without members/u,
          ],
          ["enum rea_fwd;", /enum rea_fwd without members/u],
          [
            "enum rea_mode { REA_BUSY = 1, REA_BUSY = 2 };",
            /Ghidra's C parser reported declarations: duplicate enum value: rea_mode : REA_BUSY : 2/u,
          ],
          [
            "struct { int a; };",
            /unnamed struct or union definition at line 1, column 8/u,
          ],
          [
            "struct rea_kept { char a['b']; };",
            /string or character literal at line 1, column 26/u,
          ],
          [
            'struct rea_kept { char a[sizeof("abc")]; };',
            /constant expression token sizeof/u,
          ],
          [
            "struct rea_kept { int f; int f; };",
            /rea_kept repeats member name f/u,
          ],
          ["struct rea_kept {};", /without members/u],
        ]) {
          const refusal = await first.refused(
            "define_native_data_types",
            { declarations },
            "declarations",
          );
          assert.match(refusal.message, reason);
        }
        const longDeclarations = `struct rea_kept { int a; /* ${"x".repeat(4096)} */ };`;
        await first.overLimit(
          "define_native_data_types",
          { declarations: longDeclarations },
          {
            parameter: "declarations_max_utf16",
            effective_value: 4096,
            maximum: 8192,
            default_value: 4096,
            required_value: longDeclarations.length,
          },
        );
        for (const name of [
          "rea_other",
          "rea_user",
          "rea_missing",
          "rea_callbacks",
          "rea_nested",
          "rea_kept",
          "rea_enum_t",
          "rea_mode",
          "rea_user2",
          "rea_missing_e",
          "rea_fwd",
          "rea_bad",
        ])
          assert.equal(
            await typeStatus(first, `/rea_caller_defined/${name}`),
            "unavailable",
          );
        assert.equal(
          (await first.call("inspect_native_data_type", { type: sessionType }))
            .size_bytes,
          56,
        );
        return {};
      },
    );
    await phase(
      "an applied signature is read back and changes the cached decompilation",
      async () => {
        const updated = await first.call("annotate_native_function", {
          procedure,
          comment: "caller-authored prototype",
          signature,
        });
        assert.deepEqual(updated.annotations, {
          address: updated.dossier.procedure.address,
          name: baseline.name,
          comment: "caller-authored prototype",
          inline_comment: null,
          // The prototype's own name, total, is not applied.
          signature: `double ${baseline.name}(session * s, uint mask)`,
          signature_source: "user_defined",
          calling_convention: updated.annotations.calling_convention,
        });
        // Ghidra has no const; the edit is applied and the qualifier reported.
        assert.deepEqual(updated.dropped_qualifiers, [
          { qualifier: "const", line: 1, column: 14, parameter_index: 0 },
        ]);
        // The function had no calling convention. The locked storage is the
        // default convention's, and that convention is recorded with it.
        const api = updated.dossier.native_api;
        assert.equal(api.signature_source, "user_defined");
        assert.notEqual(updated.annotations.calling_convention, "unknown");
        assert.equal(
          api.calling_convention,
          updated.annotations.calling_convention,
        );
        assert.deepEqual(
          api.parameters.map(({ name, storage }) => [name, storage]),
          process.arch === "arm64"
            ? [
                ["s", "x0:8"],
                ["mask", "w1:4"],
              ]
            : [
                ["s", "RDI:8"],
                ["mask", "ESI:4"],
              ],
        );
        assert.equal(
          api.return_type.storage,
          process.arch === "arm64" ? "d0:8" : "XMM0_Qa:8",
        );
        const after = await pseudocode(first);
        for (const field of ["s->flags", "s->score", "s->next"])
          assert.ok(after.includes(field), `pseudocode must use ${field}`);
        assert.doesNotMatch(after, /Unknown calling convention/u);
        assert.match(updated.dossier.pseudocode, /s->flags/u);
        // Readback is a valid signature edit and changes nothing.
        const replayed = await first.call("annotate_native_function", {
          procedure,
          signature: updated.annotations.signature,
        });
        assert.deepEqual(replayed.annotations, updated.annotations);
        assert.equal(replayed.dropped_qualifiers, undefined);
        // CR, CRLF and LF each end a line, and an unterminated prototype ending
        // in a line comment is terminated after that comment.
        const reflowed = await first.call("annotate_native_function", {
          procedure,
          signature:
            "double total(\r  const struct session *s,\r\n  unsigned mask)\n// edited",
        });
        assert.deepEqual(reflowed.annotations, updated.annotations);
        assert.deepEqual(reflowed.dropped_qualifiers, [
          { qualifier: "const", line: 2, column: 3, parameter_index: 0 },
        ]);
        // A terminated prototype may end in a // comment with no newline after it.
        const commented = await first.call("annotate_native_function", {
          procedure,
          signature: `${updated.annotations.signature}; // noted`,
        });
        assert.deepEqual(commented.annotations, updated.annotations);
        assert.equal(commented.dropped_qualifiers, undefined);
        return {};
      },
    );
    await phase(
      "field and type references follow the applied signatures",
      async () => {
        const cleared = await first.call("annotate_native_function", {
          procedure: clearProcedure,
          signature: "void clear(struct session *s, unsigned mask)",
        });
        assert.equal(cleared.annotations.signature_source, "user_defined");
        const clearName = cleared.annotations.name;
        const markName = (
          await first.call("procedure_info", { procedure: markProcedure })
        ).name;
        const rows = (result, name) =>
          result.references.filter((row) => row.procedure?.name === name);
        // Access kinds of s->flags rows in one function from one source. The
        // decompiler may share one field address between a test and a store,
        // which reports that address as read-write.
        const accesses = (result, name, source) =>
          new Set(
            rows(result, name)
              .filter((row) => row.matched === "flags" && row.source === source)
              .map((row) => row.access),
          );
        const reads = (kinds) => kinds.has("read") || kinds.has("read-write");
        const writes = (kinds) => kinds.has("write") || kinds.has("read-write");
        const field = await first.call("find_native_type_references", {
          type: sessionType,
          field: "flags",
        });
        const fieldRows = JSON.stringify(field.references);
        assert.equal(field.field, "flags");
        // total reads s->flags; clear tests it, then stores zero to it.
        assert.ok(
          reads(accesses(field, baseline.name, "function-signature")),
          `s->flags must be a read in ${baseline.name}: ${fieldRows}`,
        );
        const clearKinds = accesses(field, clearName, "function-signature");
        assert.ok(
          reads(clearKinds) && writes(clearKinds),
          `s->flags must be read and written in ${clearName}: ${fieldRows}`,
        );
        // Without discovery, mark's unannotated access is not reported.
        assert.deepEqual(rows(field, markName), [], fieldRows);
        assert.deepEqual(
          {
            discovery: field.coverage.discovery,
            complete: field.coverage.complete,
            signature_functions: field.coverage.signature_functions,
          },
          {
            discovery: "not-requested",
            complete: true,
            signature_functions: 2,
          },
        );
        const whole = await first.call("find_native_type_references", {
          type: sessionType,
        });
        for (const name of [baseline.name, clearName])
          assert.ok(
            rows(whole, name).some(
              (row) =>
                row.access === "declaration" &&
                row.source === "function-signature",
            ),
            `the signature applied to ${name} must be reported as a declaration`,
          );
        assert.ok(
          whole.references.some((row) => row.matched === "next"),
          "a whole-type query reports every member access",
        );
        // Discovery decompiles clear's caller mark, whose parameter takes the
        // type from the call, and reports its read as discovered.
        const discovered = await first.call("find_native_type_references", {
          type: sessionType,
          field: "flags",
          discover_types: true,
        });
        assert.equal(discovered.coverage.discovery, "ran");
        assert.ok(
          discovered.coverage.candidate_functions >
            field.coverage.candidate_functions,
        );
        assert.ok(
          reads(accesses(discovered, markName, "decompiler-discovered")),
          `discovery must report s->flags read in ${markName}: ${JSON.stringify(discovered.references)}`,
        );
        // A selected procedure outside the signature users is labeled as
        // requested, not discovered, and discovery is not applicable.
        const requested = await first.call("find_native_type_references", {
          type: sessionType,
          field: "flags",
          procedure: markProcedure,
          discover_types: true,
        });
        assert.ok(
          reads(accesses(requested, markName, "requested-procedure")),
          `a selected procedure's rows are requested: ${JSON.stringify(requested.references)}`,
        );
        assert.ok(
          requested.references.every(
            (row) => row.source !== "decompiler-discovered",
          ),
        );
        assert.deepEqual(
          {
            discovery: requested.coverage.discovery,
            signature_functions: requested.coverage.signature_functions,
            candidate_functions: requested.coverage.candidate_functions,
          },
          {
            discovery: "not-applicable",
            signature_functions: 0,
            candidate_functions: 1,
          },
        );
        const paged = await first.call("find_native_type_references", {
          type: sessionType,
          limit: 1,
        });
        assert.equal(paged.references.length, 1);
        assert.equal(paged.total_references, whole.total_references);
        assert.ok(whole.total_references > 1);
        assert.match(paged.next_cursor, /^tr1:[0-9a-f]{64}:[0-9a-f]{64}:1$/u);
        const combined = [...paged.references];
        let cursor = paged.next_cursor;
        while (cursor !== null) {
          const next = await first.call("find_native_type_references", {
            type: sessionType,
            limit: 2,
            cursor,
          });
          combined.push(...next.references);
          cursor = next.next_cursor;
        }
        assert.deepEqual(combined, whole.references);
        await first.refused(
          "find_native_type_references",
          {
            type: sessionType,
            field: "flags",
            cursor: paged.next_cursor,
          },
          "cursor",
        );
        await first.refused(
          "find_native_type_references",
          {
            type: sessionType,
            max_functions: 1,
            cursor: paged.next_cursor,
          },
          "cursor",
        );
        await first.call("annotate_native_function", {
          procedure: clearProcedure,
          signature: "void clear(void)",
        });
        try {
          await first.refused(
            "find_native_type_references",
            {
              type: sessionType,
              cursor: paged.next_cursor,
            },
            "cursor",
          );
          const restarted = await first.call("find_native_type_references", {
            type: sessionType,
          });
          assert.ok(restarted.references.length > 0);
        } finally {
          await first.call("annotate_native_function", {
            procedure: clearProcedure,
            signature: cleared.annotations.signature,
          });
        }
        assert.match(
          (
            await first.refused(
              "find_native_type_references",
              { type: sessionType, field: "missing" },
              "field",
            )
          ).action,
          /inspect_native_data_type/u,
        );
        await first.refused(
          "find_native_type_references",
          { type: "/rea_caller_defined/absent" },
          "type",
        );
        return {
          field_references: field.total_references,
          type_references: whole.total_references,
          discovery_candidates: discovered.coverage.candidate_functions,
          discovered_rows: discovered.references.filter(
            (row) => row.source === "decompiler-discovered",
          ).length,
        };
      },
    );
    await phase(
      "enum members, union fields and typedefs keep their identity",
      async () => {
        const annotate = async (procedure_, signature_) =>
          (
            await first.call("annotate_native_function", {
              procedure: procedure_,
              signature: signature_,
            })
          ).annotations.name;
        const modeName = await annotate(
          modeProcedure,
          "int mode_busy(enum mode m)",
        );
        const modeSwitchName = await annotate(
          modeSwitchProcedure,
          "int mode_switch(enum mode m)",
        );
        const intSwitchName = await annotate(
          intSwitchProcedure,
          "int int_switch(int m)",
        );
        const valueName = await annotate(
          valueProcedure,
          "int value_int(union value *v)",
        );
        const countName = await annotate(
          countProcedure,
          "unsigned long count_scale(count_t n)",
        );
        const plainName = await annotate(
          plainProcedure,
          "unsigned long plain_scale(unsigned long n)",
        );
        const rows = (result, name) =>
          result.references.filter((row) => row.procedure?.name === name);
        const modeSwitchCode = await first.call("procedure_pseudo_code", {
          detail: "complete",
          procedure: modeSwitchProcedure,
        });
        assert.match(
          modeSwitchCode,
          /switch\b[\s\S]*case\s+BUSY\s*:/u,
          `mode_switch must decompile as a switch with case BUSY: ${modeSwitchCode}`,
        );
        // The decompiler types 5 as BUSY where it is compared with an enum mode
        // or used as a switch case label on an enum mode operand.
        const member = await first.call("find_native_type_references", {
          type: "/rea_caller_defined/mode",
          field: "BUSY",
        });
        const memberRows = JSON.stringify(member.references);
        assert.equal(member.coverage.listing_searched, true);
        assert.ok(
          rows(member, modeName).some(
            (row) =>
              row.matched === "BUSY" && row.source === "function-signature",
          ),
          `BUSY must be matched in ${modeName}: ${memberRows}`,
        );
        assert.ok(
          rows(member, modeSwitchName).some(
            (row) =>
              row.matched === "BUSY" && row.source === "function-signature",
          ),
          `BUSY switch case must be matched in ${modeSwitchName}: ${memberRows}`,
        );
        assert.deepEqual(rows(member, intSwitchName), [], memberRows);
        assert.ok(member.coverage.complete, memberRows);
        // An int-typed switch with case 5 is not reported as enum mode::BUSY.
        const intSwitchMember = await first.call(
          "find_native_type_references",
          {
            type: "/rea_caller_defined/mode",
            field: "BUSY",
            procedure: intSwitchProcedure,
          },
        );
        assert.equal(intSwitchMember.coverage.functions_examined, 1);
        assert.deepEqual(intSwitchMember.references, []);
        // A union member read through the annotated pointer is a field read.
        const field = await first.call("find_native_type_references", {
          type: "/rea_caller_defined/value",
          field: "i",
        });
        const fieldRows = JSON.stringify(field.references);
        assert.ok(
          rows(field, valueName).some(
            (row) =>
              row.matched === "i" &&
              (row.access === "read" || row.access === "read-write") &&
              row.source === "function-signature",
          ),
          `value->i must be a read in ${valueName}: ${fieldRows}`,
        );
        // A typedef is its own identity: plain_scale's unsigned long, and any
        // other function using the base type, are not uses of count_t.
        const alias = await first.call("find_native_type_references", {
          type: "/rea_caller_defined/count_t",
        });
        const aliasRows = JSON.stringify(alias.references);
        assert.ok(
          rows(alias, countName).some(
            (row) =>
              row.access === "declaration" &&
              row.matched === "count_t" &&
              row.source === "function-signature",
          ),
          `count_scale's count_t parameter must be reported: ${aliasRows}`,
        );
        assert.deepEqual(rows(alias, plainName), [], aliasRows);
        assert.deepEqual(
          [...new Set(alias.references.map((row) => row.procedure?.name))],
          [countName],
          aliasRows,
        );
        assert.equal(alias.coverage.signature_functions, 1, aliasRows);
        assert.deepEqual(alias.coverage.failed_functions, []);
        return {
          enum_member_references: member.total_references,
          union_field_references: field.total_references,
          typedef_references: alias.total_references,
        };
      },
    );
    await first.call("close_binary");
  } finally {
    await first.close();
  }

  await phase(
    "checkpoint mode restores the types and prototype in a new process",
    async () => {
      const second = await connect();
      try {
        await second.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        const restored = await pseudocode(second);
        assert.doesNotMatch(restored, /Unknown calling convention/u);
        for (const field of ["s->flags", "s->score", "s->next"])
          assert.ok(
            restored.includes(field),
            `restored pseudocode must use ${field}`,
          );
        const layout = await second.call("inspect_native_data_type", {
          type: sessionType,
        });
        assert.equal(layout.status, "available");
        assert.equal(layout.source, "caller-defined");
        const repeated = await second.call("define_native_data_types", {
          declarations: sessionDeclaration,
        });
        assert.deepEqual(
          repeated.types.map(({ status }) => status),
          ["unchanged"],
        );
        await second.call("close_binary");
        return {};
      } finally {
        await second.close();
      }
    },
  );
  await phase(
    "per-call bounds reach the bridge and bound the parsed text",
    async () => {
      const bounded = await connect();
      try {
        await bounded.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        const over = `double total(struct session *s, unsigned mask /* ${"x".repeat(20)} */)`;
        await bounded.overLimit(
          "annotate_native_function",
          { procedure, signature: over, signature_max_utf16: 64 },
          {
            parameter: "signature_max_utf16",
            effective_value: 64,
            maximum: 4096,
            default_value: 2048,
            required_value: over.length,
          },
        );
        const declarations =
          "struct rea_bounded { int first; int second; int third; };";
        await bounded.overLimit(
          "define_native_data_types",
          { declarations, declarations_max_utf16: 48 },
          {
            parameter: "declarations_max_utf16",
            effective_value: 48,
            maximum: 8192,
            default_value: 4096,
            required_value: declarations.length,
          },
        );
        assert.equal(
          await typeStatus(bounded, "/rea_caller_defined/rea_bounded"),
          "unavailable",
        );
        // A prototype of exactly the admitted length, without the semicolon
        // the parser needs, is applied.
        const exact = "double total(struct session *s, unsigned mask)".replace(
          ")",
          `${" ".repeat(64 - 46)})`,
        );
        assert.equal(exact.length, 64);
        const fitted = await bounded.call("annotate_native_function", {
          procedure,
          signature: exact,
          signature_max_utf16: 64,
        });
        assert.equal(fitted.annotations.signature_source, "user_defined");
        assert.equal(fitted.dropped_qualifiers, undefined);
        // Text within the lowered bound is still applied.
        const within = await bounded.call("define_native_data_types", {
          declarations: "struct rea_small { int a[2]; };",
          declarations_max_utf16: 48,
        });
        assert.deepEqual(
          within.types.map(({ name, size_bytes }) => [name, size_bytes]),
          [["rea_small", 8]],
        );
        await bounded.call("close_binary");
        return {};
      } finally {
        await bounded.close();
      }
    },
  );
  await phase(
    "function-pointer members and typedefs are stored with their prototypes",
    async () => {
      const callbacks = await connect();
      try {
        await callbacks.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        const declarations =
          "typedef long (*rea_cb)(long value);\n" +
          "struct rea_ops { int (*open)(const char *path, int flags); void (*close)(int fd); " +
          "char *(*name)(void); int (*log)(const char *format, ...); int __cdecl (*conv)(int); " +
          "int (*table[4])(int); int (**indirect)(int); rea_cb cb; void (*take)(rea_cb inner); " +
          "int (*next)(struct rea_ops *self); char tail; };";
        const defined = await callbacks.call("define_native_data_types", {
          declarations,
        });
        assert.deepEqual(
          defined.types.map((type) => [type.id, type.kind, type.status]),
          [
            ["/rea_caller_defined/rea_cb", "typedef", "defined"],
            ["/rea_caller_defined/rea_ops", "struct", "defined"],
          ],
        );
        // Parameter qualifiers are reported as dropped, as elsewhere.
        assert.deepEqual(
          defined.dropped_qualifiers.map((item) => item.qualifier),
          ["const", "const"],
        );
        const inspect = (type) =>
          callbacks.call("inspect_native_data_type", { type });
        const ops = await inspect("/rea_caller_defined/rea_ops");
        // The fixture is built for the 64-bit host, so pointers are 8 bytes.
        assert.deepEqual(
          ops.fields.map((field) => [
            field.name,
            field.offset_bytes,
            field.size_bytes,
            field.type_id,
          ]),
          [
            ["open", 0, 8, "/rea_caller_defined/rea_ops.open *"],
            ["close", 8, 8, "/rea_caller_defined/rea_ops.close *"],
            ["name", 16, 8, "/rea_caller_defined/rea_ops.name *"],
            ["log", 24, 8, "/rea_caller_defined/rea_ops.log *"],
            ["conv", 32, 8, "/rea_caller_defined/rea_ops.conv *"],
            ["table", 40, 32, "/rea_caller_defined/rea_ops.table *[4]"],
            ["indirect", 72, 8, "/rea_caller_defined/rea_ops.indirect * *"],
            ["cb", 80, 8, "/rea_caller_defined/rea_cb"],
            ["take", 88, 8, "/rea_caller_defined/rea_ops.take *"],
            ["next", 96, 8, "/rea_caller_defined/rea_ops.next *"],
            ["tail", 104, 1, "/char"],
          ],
        );
        assert.equal(ops.size_bytes, 112);
        const prototype = async (type) => {
          const inspected = await inspect(type);
          assert.equal(inspected.kind, "function");
          assert.equal(inspected.source, "caller-defined");
          const { total_parameters, parameters_truncated, ...definition } =
            inspected.function_definition;
          assert.equal(total_parameters, definition.parameters.length);
          assert.equal(parameters_truncated, false);
          return definition;
        };
        const unnamed = (type) => ({ name: null, type });
        assert.deepEqual(await prototype("/rea_caller_defined/rea_ops.open"), {
          return_type: "/int",
          parameters: [
            { name: "path", type: "/char *" },
            { name: "flags", type: "/int" },
          ],
          varargs: false,
          calling_convention: "unknown",
        });
        assert.deepEqual(await prototype("/rea_caller_defined/rea_ops.name"), {
          return_type: "/char *",
          parameters: [],
          varargs: false,
          calling_convention: "unknown",
        });
        assert.deepEqual(await prototype("/rea_caller_defined/rea_ops.log"), {
          return_type: "/int",
          parameters: [{ name: "format", type: "/char *" }],
          varargs: true,
          calling_convention: "unknown",
        });
        assert.deepEqual(await prototype("/rea_caller_defined/rea_ops.conv"), {
          return_type: "/int",
          parameters: [unnamed("/int")],
          varargs: false,
          calling_convention: "__cdecl",
        });
        for (const member of ["table", "indirect"])
          assert.deepEqual(
            await prototype(`/rea_caller_defined/rea_ops.${member}`),
            {
              return_type: "/int",
              parameters: [unnamed("/int")],
              varargs: false,
              calling_convention: "unknown",
            },
          );
        assert.deepEqual(await prototype("/rea_caller_defined/rea_ops.take"), {
          return_type: "/void",
          parameters: [{ name: "inner", type: "/rea_caller_defined/rea_cb" }],
          varargs: false,
          calling_convention: "unknown",
        });
        assert.deepEqual(await prototype("/rea_caller_defined/rea_ops.next"), {
          return_type: "/int",
          parameters: [{ name: "self", type: "/rea_caller_defined/rea_ops *" }],
          varargs: false,
          calling_convention: "unknown",
        });
        assert.equal(
          (await inspect("/rea_caller_defined/rea_cb")).referenced_type,
          "/rea_caller_defined/rea_cb.target *",
        );
        assert.deepEqual(await prototype("/rea_caller_defined/rea_cb.target"), {
          return_type: "/long",
          parameters: [{ name: "value", type: "/long" }],
          varargs: false,
          calling_convention: "unknown",
        });
        // The function types are named by declarator, so a repeat is idempotent
        // and a differing one is refused without changing anything.
        const repeated = await callbacks.call("define_native_data_types", {
          declarations,
        });
        assert.deepEqual(
          repeated.types.map((type) => type.status),
          ["unchanged", "unchanged"],
        );
        const changed = await callbacks.refused(
          "define_native_data_types",
          {
            declarations:
              "struct rea_ops { long (*open)(const char *path, int flags); };",
          },
          "declarations",
        );
        assert.match(changed.message, /rea_ops\.open/u);
        assert.equal(
          (await prototype("/rea_caller_defined/rea_ops.open")).return_type,
          "/int",
        );
        // Comma-separated function-pointer declarators share the return type
        // and a calling convention written before the first one.
        const separated = await callbacks.call("define_native_data_types", {
          declarations:
            "struct rea_pair { int __cdecl (*open)(int), (*close)(long fd), count; };\n" +
            "typedef char (*rea_read_cb)(int), (*rea_write_cb)(short);",
        });
        assert.deepEqual(
          separated.types.map((type) => [type.id, type.status]),
          [
            ["/rea_caller_defined/rea_pair", "defined"],
            ["/rea_caller_defined/rea_read_cb", "defined"],
            ["/rea_caller_defined/rea_write_cb", "defined"],
          ],
        );
        assert.deepEqual(
          (await inspect("/rea_caller_defined/rea_pair")).fields.map(
            (field) => [field.name, field.offset_bytes, field.type_id],
          ),
          [
            ["open", 0, "/rea_caller_defined/rea_pair.open *"],
            ["close", 8, "/rea_caller_defined/rea_pair.close *"],
            ["count", 16, "/int"],
          ],
        );
        assert.deepEqual(await prototype("/rea_caller_defined/rea_pair.open"), {
          return_type: "/int",
          parameters: [unnamed("/int")],
          varargs: false,
          calling_convention: "__cdecl",
        });
        assert.deepEqual(
          await prototype("/rea_caller_defined/rea_pair.close"),
          {
            return_type: "/int",
            parameters: [{ name: "fd", type: "/long" }],
            varargs: false,
            calling_convention: "__cdecl",
          },
        );
        assert.deepEqual(
          await prototype("/rea_caller_defined/rea_write_cb.target"),
          {
            return_type: "/char",
            parameters: [unnamed("/short")],
            varargs: false,
            calling_convention: "unknown",
          },
        );
        await callbacks.call("close_binary");
        return { function_pointer_members: ops.fields.length };
      } finally {
        await callbacks.close();
      }
    },
  );
  await phase(
    "caller floods within the length bounds are refused and the session survives",
    async () => {
      const flood = await connect();
      try {
        await flood.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        const kept = await flood.call("define_native_data_types", {
          declarations: "struct rea_survivor { int a; };",
        });
        assert.equal(kept.types[0].status, "defined");
        const max = 8192;
        const floods = [
          [
            "define_native_data_types",
            { declarations: "[".repeat(max), declarations_max_utf16: max },
          ],
          [
            "define_native_data_types",
            {
              declarations: `struct rea_flood { char ${"(".repeat(max - 30)}`,
              declarations_max_utf16: max,
            },
          ],
          [
            "define_native_data_types",
            {
              declarations: `struct rea_flood { int a${"[1]".repeat((max - 40) / 3)}; };`,
              declarations_max_utf16: max,
            },
          ],
          [
            "define_native_data_types",
            {
              declarations: `struct rea_flood { int ${"*".repeat(max - 40)} p; };`,
              declarations_max_utf16: max,
            },
          ],
          [
            "define_native_data_types",
            {
              // Each typedef adds a pointer level and a typedef level.
              declarations: Array.from(
                { length: 300 },
                (_, index) =>
                  `typedef ${index === 0 ? "int" : `t${String(index - 1)}`} *t${String(index)};`,
              ).join(""),
              declarations_max_utf16: max,
            },
          ],
          [
            "annotate_native_function",
            {
              procedure,
              signature: "[".repeat(4096),
              signature_max_utf16: 4096,
            },
          ],
          [
            "annotate_native_function",
            {
              procedure,
              signature: `int total(int ${"*".repeat(4000)} p)`,
              signature_max_utf16: 4096,
            },
          ],
          [
            "annotate_native_function",
            {
              procedure,
              signature: `int total(${"(".repeat(4000)}`,
              signature_max_utf16: 4096,
            },
          ],
        ];
        const outcomes = [];
        const errors = [];
        for (const [name, args] of floods) {
          // Each is refused with a typed result, never a lost connection.
          const error = requireMcpToolError(await flood.raw(name, args));
          outcomes.push(error.code);
          errors.push(error);
        }
        // The whole chain is measured: the struct, max - 40 pointers, then int.
        assert.match(
          errors[3].message,
          new RegExp(
            `defines rea_flood, chained ${String(max - 40 + 2)} levels deep .*, above the 256-level limit`,
            "u",
          ),
        );
        assert.equal(errors[3].details.refusal.kind, "fixed_ceiling");
        assert.match(
          errors[3].remediation.action,
          /only fewer nested pointer, array, typedef or member levels does/u,
        );
        // Pointer, array and typedef chains are the depth ceiling. Ghidra's parser
        // walks them; storage does not.
        assert.deepEqual(outcomes, [
          "invalid_request",
          "invalid_request",
          "resource_constraint",
          "resource_constraint",
          "resource_constraint",
          "invalid_request",
          "resource_constraint",
          "resource_constraint",
        ]);
        assert.equal(
          (
            await flood.call("inspect_native_data_type", {
              type: "/rea_caller_defined/rea_survivor",
            })
          ).status,
          "available",
        );
        // A typedef of an anonymous composite is stored as the composite
        // itself, so 254 pointers behind its int member chain 256 levels and
        // define; one more pointer chains 257 and is refused.
        const anonymous = await flood.call("define_native_data_types", {
          declarations: `typedef struct { int ${"*".repeat(254)} x; } rea_anon;`,
          declarations_max_utf16: max,
        });
        assert.equal(anonymous.types[0].status, "defined");
        assert.equal(
          requireMcpToolError(
            await flood.raw("define_native_data_types", {
              declarations: `typedef struct { int ${"*".repeat(255)} x; } rea_anon_deep;`,
              declarations_max_utf16: max,
            }),
          ).code,
          "resource_constraint",
        );
        // A grouped signature name carries the same pointer chain.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int ${"*".repeat(4000)} (total)(void)`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // A calling convention inside the function-pointer parenthesis does
        // not hide the pointer chain behind it.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int total(int (__stdcall ${"*".repeat(4000)}p)(void))`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // Array suffixes on a grouped signature name count toward its chain.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int (__stdcall ${"*".repeat(255)}f${"[]".repeat(1900)})(void)`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // The same chain with no declarator name is still part of the parsed type.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int total(int (__stdcall ${"*".repeat(255)}${"[]".repeat(1900)})(void))`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // Suffix arrays after an inner grouped close count too, so nested
        // grouping cannot hide the chain behind the first closing paren.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int (__stdcall ${"*".repeat(255)}((f)${"[]".repeat(1900)}))(void)`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // A grouped declarator nested inside a pointer group is part of the
        // parsed chain.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int (__stdcall *(__stdcall ${"*".repeat(4000)}f(void)))(void)`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // A trailing comma-separated declarator is part of the parsed chain.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int first(void), second(int ${"*".repeat(4000)} p)`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // A function suffix inside a grouped declarator is part of the parsed chain.
        assert.equal(
          requireMcpToolError(
            await flood.raw("annotate_native_function", {
              procedure,
              signature: `int (__stdcall *f(int ${"*".repeat(4000)} p))(void)`,
              signature_max_utf16: 4096,
            }),
          ).code,
          "resource_constraint",
        );
        // A missing closing parenthesis is a parser rejection once the
        // declarator fits the parse stack, and stores nothing.
        const incomplete = requireMcpToolError(
          await flood.raw("annotate_native_function", {
            procedure,
            signature: `int total(int ${"*".repeat(4000)} p`,
            signature_max_utf16: 4096,
          }),
        );
        assert.equal(incomplete.code, "invalid_request");
        assert.equal(
          incomplete.details?.diagnostics?.remote_code,
          "invalid_function_signature",
        );
        // A tag and an unrelated typedef share a Ghidra name only when they
        // are one type, so this text conflicts and stores nothing; the
        // chained case below still measures the tag chain on its own.
        const shared = requireMcpToolError(
          await flood.raw("define_native_data_types", {
            declarations:
              "struct rea_shared { int x; }; typedef int rea_shared; struct rea_uses { struct rea_shared *p; };",
            declarations_max_utf16: max,
          }),
        );
        assert.equal(shared.code, "invalid_request");
        assert.equal(
          shared.details?.diagnostics?.remote_code,
          "conflicting_type_definitions",
        );
        assert.equal(
          requireMcpToolError(
            await flood.raw("define_native_data_types", {
              declarations: [0, 1, 2]
                .map(
                  (index) =>
                    `struct rea_chain${String(index)} { ${index === 0 ? "int" : `struct rea_chain${String(index - 1)}`} ${"*".repeat(250)} x; }; typedef int rea_chain${String(index)};`,
                )
                .join(""),
              declarations_max_utf16: max,
            }),
          ).code,
          "resource_constraint",
        );
        // Measuring a tag body does not make a same-named typedef recursive:
        // its recorded depth still chains through the member.
        assert.equal(
          requireMcpToolError(
            await flood.raw("define_native_data_types", {
              declarations: `typedef int ${"*".repeat(250)} rea_in_progress; struct rea_in_progress { rea_in_progress ${"*".repeat(250)} x; };`,
              declarations_max_utf16: max,
            }),
          ).code,
          "resource_constraint",
        );
        // A redundant forward declaration after a definition does not erase
        // the completed tag depth the next definition chains through.
        assert.equal(
          requireMcpToolError(
            await flood.raw("define_native_data_types", {
              declarations: [0, 1, 2]
                .map(
                  (index) =>
                    `struct rea_forward${String(index)} { ${index === 0 ? "int" : `struct rea_forward${String(index - 1)}`} ${"*".repeat(250)} x; }; struct rea_forward${String(index)};`,
                )
                .join(""),
              declarations_max_utf16: max,
            }),
          ).code,
          "resource_constraint",
        );
        // A held database lock would fail this close's checkpoint save.
        await flood.call("close_binary");
        return { flood_outcomes: outcomes };
      } finally {
        await flood.close();
      }
    },
  );
  await phase(
    "a refused definition leaves an existing empty composite unchanged",
    async () => {
      const opaque = await connect();
      try {
        await opaque.call("open_binary", {
          path: opaqueTarget,
          provider_id: "ghidra",
        });
        const placeholder = "/DWARF/_UNCATEGORIZED_/rea_opaque";
        const fields = async () => {
          const type = await opaque.call("inspect_native_data_type", {
            type: placeholder,
          });
          assert.equal(type.status, "available");
          return type.fields.length;
        };
        assert.equal(await fields(), 0);
        // Ghidra's parser fills this empty composite in place. The call refuses
        // that replacement, and the placeholder stays empty.
        const conflict = requireMcpToolError(
          await opaque.raw("define_native_data_types", {
            declarations: "struct rea_opaque { int x; };",
          }),
        );
        assert.equal(conflict.code, "invalid_request");
        assert.equal(conflict.retryable, false);
        assert.equal(
          conflict.details?.diagnostics?.remote_code,
          "data_type_conflict",
        );
        assert.deepEqual(
          conflict.details?.issues?.map((issue) => ({
            path: issue.path,
            reason: issue.reason,
          })),
          [{ path: ["declarations"], reason: "invalid_value" }],
        );
        assert.equal(await fields(), 0);
        // A parser diagnostic is refused, and the edit's rollback covers parsing.
        const diagnostic = await opaque.refused(
          "define_native_data_types",
          {
            declarations:
              "struct rea_opaque { int x; }; enum rea_mode { REA_BUSY = 1, REA_BUSY = 2 };",
          },
          "declarations",
        );
        assert.match(
          diagnostic.message,
          /duplicate enum value: rea_mode : REA_BUSY : 2/u,
        );
        assert.equal(await fields(), 0);
        await opaque.call("close_binary");
        return {};
      } finally {
        await opaque.close();
      }
    },
  );
  assert.equal(await sha256File(target), targetDigest);
  assert.deepEqual(await readdir(runtime), []);
  report.status = "verified";
} catch (cause) {
  report.status = "failed";
  report.error = cause instanceof Error ? cause.stack : String(cause);
  process.exitCode = 1;
} finally {
  await finishGhidraRetainedWorkspace({ workspace, commands, run, report });
}
