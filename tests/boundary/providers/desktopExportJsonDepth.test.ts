import { execFileSync } from "node:child_process";

import { beforeAll, expect, it } from "vitest";

import {
  PYTHON_HELPERS,
  PYTHON_IMPORTS,
} from "../../../src/domain/desktop/appExportPython.js";
import {
  detectStateFormat,
  textualView,
} from "../../../src/domain/desktop/stateFormats.js";

const arrays = "[".repeat(1500) + "1" + "]".repeat(1500);
const objects = '{"a":'.repeat(1500) + "1" + "}".repeat(1500);
const cases = [
  ["discarded arrays", `{"value":${arrays},"value":"done"}`, true],
  ["discarded objects", `{"value":${objects},"value":"done"}`, true],
  ["escaped duplicate key", `{"val\\u0075e":${arrays},"value":"done"}`, true],
  ["retained deep value", `{"value":${arrays}}`, false],
  [
    "retained value beyond the native reviver stack",
    "[".repeat(20_000) + "1" + "]".repeat(20_000),
    false,
  ],
  [
    "retained deep inexact number",
    `{"value":${"[".repeat(600)}9007199254740993${"]".repeat(600)}}`,
    false,
  ],
  [
    "deep overwritten inexact number",
    `{"value":${"[".repeat(600)}{"x":9007199254740993,"x":1}${"]".repeat(600)}}`,
    false,
  ],
  [
    "deep empty-key overwrite",
    `{"value":${"[".repeat(600)}{"":9007199254740993,"":1}${"]".repeat(600)}}`,
    false,
  ],
  [
    "deep multiple inexact keys with one overwritten",
    `{"value":${"[".repeat(600)}{"a":9007199254740993,"b":9007199254740993,"a":1}${"]".repeat(600)}}`,
    false,
  ],
  [
    "deep multiple inexact keys all overwritten",
    `{"value":${"[".repeat(600)}{"a":9007199254740993,"b":9007199254740993,"a":1,"b":2}${"]".repeat(600)}}`,
    false,
  ],
  [
    "deep inexact key replaced by inexact",
    `{"value":${"[".repeat(600)}{"a":9007199254740993,"a":9007199254740995}${"]".repeat(600)}}`,
    false,
  ],
  [
    "deep escaped duplicate overwritten",
    `{"value":${"[".repeat(600)}{"\\u0061":9007199254740993,"a":1}${"]".repeat(600)}}`,
    false,
  ],
  [
    "discarded deep inexact subtree",
    `{"value":${"[".repeat(600)}9007199254740993${"]".repeat(600)},"value":"done"}`,
    true,
  ],
  ["last admitted depth", "[".repeat(500) + "1" + "]".repeat(500), true],
  ["empty container at limit", "[".repeat(501) + "]".repeat(501), true],
  ["empty container over limit", "[".repeat(502) + "]".repeat(502), false],
  ["trailing comma", `{"value":${arrays},"value":"done",}`, false],
  ["missing value", `{"value":${arrays},"value":}`, false],
  ["wrong closing bracket", `{"value":${arrays},"value":"done"]`, false],
] as const;

const runPython = (program: string, input?: unknown): unknown => {
  const imports = PYTHON_IMPORTS.split("\n")
    .filter((line) => !line.includes("agentenv_protocol"))
    .join("\n");
  return JSON.parse(
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      ["-I", "-B", "-X", "utf8", "-"],
      {
        input: `${imports}${PYTHON_HELPERS}\n${program}`.replace("INPUT", () =>
          JSON.stringify(JSON.stringify(input)),
        ),
        encoding: "utf8",
        timeout: 30_000,
      },
    ),
  );
};

let views: { format: string; view: unknown; error?: string }[] = [];
beforeAll(() => {
  views = runPython(
    `print(json.dumps([_text_view("state.json", text, len(text.encode("utf-8"))) for text in json.loads(INPUT)], default=repr))`,
    cases.map(([, text]) => text),
  ) as typeof views;
});

it.each(cases.map((row, index) => [...row, index] as const))(
  "reads JSON with %s",
  (name, text, readable, index) => {
    const output = views[index];
    const bytes = Buffer.from(text);
    const format = detectStateFormat("state.json", bytes);
    if (format !== "json" && format !== "text")
      throw new Error(`Unexpected native format ${format}`);
    const native = textualView(format, bytes);
    expect(format === "json" && native.ok).toBe(readable);
    expect(output?.format).toBe(format);
    if (native.ok) {
      expect(output?.error).toBeUndefined();
      if (format === "json") expect(output).toMatchObject({ truncated: false });
      expect(JSON.stringify(output?.view)).toBe(JSON.stringify(native.value));
      if (
        readable &&
        (name.startsWith("discarded") || name === "escaped duplicate key")
      )
        expect(output?.view).toEqual({ value: "done" });
    } else {
      expect(output?.view).toBeNull();
      expect(output?.error).toBe(native.error);
    }
  },
);

const TOO_DEEP = {
  format: "json",
  view: null,
  error: "nested deeper than the 500 levels a JSON view keeps",
};

it.each([
  ["a retained deep value", `"[" * 20_000 + "0" + "]" * 20_000`, TOO_DEEP],
  [
    "an overwritten deep value",
    `'{"value":' + "[" * 20_000 + "1" + "]" * 20_000 + ',"value":"done"}'`,
    { format: "json", view: { value: "done" }, truncated: false },
  ],
  [
    "a wide container past the depth limit",
    `"[" * 501 + ",".join(['"abc"'] * 50_000) + "]" * 501`,
    TOO_DEEP,
  ],
])("bounds what it builds for %s", (_name, text, entry) => {
  expect(
    runPython(`
import tracemalloc
text = ${text}
recursion_limit = sys.getrecursionlimit()
tracemalloc.start()
entry = _json_view(text, len(text))
peak = tracemalloc.get_traced_memory()[1]
print(json.dumps({"entry": entry, "peak": peak, "recursion_unchanged": sys.getrecursionlimit() == recursion_limit}))
`),
  ).toEqual({
    entry,
    peak: expect.toSatisfy((peak: number) => peak < 1024 * 1024),
    recursion_unchanged: true,
  });
});
