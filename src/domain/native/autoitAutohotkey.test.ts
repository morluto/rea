import { describe, expect, it } from "vitest";
import {
  AU3_CONTAINER_MAGIC,
  autoitAutohotkeySchema,
  classifyCompiledScript,
  countTextLines,
  readAu3Subtype,
  readAutohotkeyScript,
  type AutoitAutohotkeyReport,
} from "./autoitAutohotkey.js";

const script = (
  text: string,
): AutoitAutohotkeyReport["autohotkey_scripts"][number] => ({
  resource: { kind: "id", id: 1 },
  offset: 0,
  bytes: text.length,
  sha256: "0".repeat(64),
  compiler_version: "1.1.37.01",
  utf8_bom: false,
  encoding: "utf-8",
  text,
  text_omitted: null,
});

const container: AutoitAutohotkeyReport["autoit_containers"][number] = {
  location: "overlay",
  offset: 0,
  bytes: 24,
  subtype: "EA05",
  subtype_hex: "45413035",
};

describe("compiled script verdict", () => {
  it.each([
    [[script("x")], [], [], "identified", "autohotkey", null],
    [[], [container], [], "identified", "autoit", null],
    [[script("x")], [container], [], "unknown", null, "conflicting_markers"],
    [[], [], ["UPX0", "UPX1"], "unknown", null, "packed"],
    [[], [], [], "unknown", null, "no_markers"],
  ] as const)(
    "derives the verdict from payloads %#",
    (scripts, containers, packers, status, compiler, reason) => {
      expect(
        classifyCompiledScript({
          autohotkey_scripts: [...scripts],
          autoit_containers: [...containers],
          packer_sections: [...packers],
        }),
      ).toMatchObject({ status, compiler, unknown_reason: reason });
    },
  );

  it("rejects a verdict the payloads do not support", () => {
    const parsed = autoitAutohotkeySchema.safeParse({
      artifact: { path: "/a.exe", sha256: "0".repeat(64), bytes: 24 },
      format: "pe",
      architecture: "x86",
      verdict: {
        status: "identified",
        compiler: "autohotkey",
        unknown_reason: null,
        basis: "claimed",
      },
      autohotkey_scripts: [],
      autoit_containers: [container],
      packer_sections: [],
      limitations: ["bounded"],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a verdict whose basis contradicts its payloads", () => {
    const expected = classifyCompiledScript({
      autohotkey_scripts: [],
      autoit_containers: [container],
      packer_sections: [],
    });
    const parsed = autoitAutohotkeySchema.safeParse({
      artifact: { path: "/a.exe", sha256: "0".repeat(64), bytes: 24 },
      format: "pe",
      architecture: "x86",
      verdict: { ...expected, basis: "WRONG BASIS INVENTED" },
      autohotkey_scripts: [],
      autoit_containers: [container],
      packer_sections: [],
      limitations: ["bounded"],
    });
    expect(parsed.success).toBe(false);
  });
});

describe("AutoHotkey script payload", () => {
  it("reads the Ahk2Exe compiler line and strips a UTF-8 BOM", () => {
    const body = "; <COMPILER: v2.0.18>\r\nMsgBox 'é'\r\n";
    expect(
      readAutohotkeyScript(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]),
      ),
    ).toEqual({
      compiler_version: "2.0.18",
      utf8_bom: true,
      encoding: "utf-8",
      text: body,
      text_omitted: null,
    });
  });

  it("reads a compiler line terminated by EOF or a lone CR", () => {
    expect(
      readAutohotkeyScript(Buffer.from("; <COMPILER: v1.1.37.01>")),
    ).toMatchObject({ compiler_version: "1.1.37.01" });
    expect(
      readAutohotkeyScript(Buffer.from("; <COMPILER: v1.1.37.01>\rMsgBox")),
    ).toMatchObject({ compiler_version: "1.1.37.01" });
  });

  it("keeps text without a compiler line and withholds non-UTF-8 text", () => {
    expect(readAutohotkeyScript(Buffer.from("MsgBox hi\n"))).toMatchObject({
      compiler_version: null,
      encoding: "utf-8",
      text: "MsgBox hi\n",
    });
    expect(readAutohotkeyScript(Buffer.from([0x3b, 0xff, 0xfe]))).toEqual({
      compiler_version: null,
      utf8_bom: false,
      encoding: "not-utf-8",
      text: null,
      text_omitted: null,
    });
  });

  it("omits text whose escaped JSON exceeds the remaining Evidence allowance", () => {
    // JSON.stringify("a\u0000") is 9 code units: quotes, "a" and a 6-unit escape.
    const bytes = Buffer.from("a\u0000");
    expect(readAutohotkeyScript(bytes, 9)).toMatchObject({
      text: "a\u0000",
      text_omitted: null,
    });
    expect(readAutohotkeyScript(bytes, 8)).toEqual({
      compiler_version: null,
      utf8_bom: false,
      encoding: "utf-8",
      text: null,
      text_omitted: "exceeds-evidence-size",
    });
  });

  it("rejects text that contradicts its encoding or omission", () => {
    const report = (
      patch: Partial<AutoitAutohotkeyReport["autohotkey_scripts"][number]>,
    ) => {
      const scripts = [{ ...script("MsgBox\n"), ...patch }];
      return autoitAutohotkeySchema.safeParse({
        artifact: { path: "/tmp/a.exe", sha256: "0".repeat(64), bytes: 1 },
        format: "pe",
        architecture: null,
        verdict: classifyCompiledScript({
          autohotkey_scripts: scripts,
          autoit_containers: [],
          packer_sections: [],
        }),
        autohotkey_scripts: scripts,
        autoit_containers: [],
        packer_sections: [],
        limitations: ["x"],
      }).success;
    };
    expect(report({})).toBe(true);
    expect(report({ text: null, text_omitted: "exceeds-evidence-size" })).toBe(
      true,
    );
    expect(report({ text_omitted: "exceeds-evidence-size" })).toBe(false);
    expect(report({ text: null })).toBe(false);
    expect(
      report({
        encoding: "not-utf-8",
        text: null,
        text_omitted: "exceeds-evidence-size",
      }),
    ).toBe(false);
  });
});

describe("script line count", () => {
  it.each([
    ["", 0],
    ["one", 1],
    ["one\n", 1],
    ["one\r\ntwo", 2],
    ["one\rtwo\r", 2],
    ["\n\n\n", 3],
    ["a\r\n\r\nb\n", 3],
  ] as const)("counts %j as %i lines", (text, lines) => {
    expect(countTextLines(text)).toBe(lines);
  });
});

describe("AU3 container header", () => {
  it("reads printable and binary subtypes after the magic", () => {
    expect(
      readAu3Subtype(Buffer.concat([AU3_CONTAINER_MAGIC, Buffer.from("EA06")])),
    ).toEqual({ subtype: "EA06", subtype_hex: "45413036" });
    expect(
      readAu3Subtype(
        Buffer.concat([AU3_CONTAINER_MAGIC, Buffer.from([0, 1, 2, 3])]),
      ),
    ).toEqual({ subtype: "00010203", subtype_hex: "00010203" });
  });

  it("requires the AU3! tag and a complete subtype", () => {
    // Interpreter stubs carry the 16-byte magic without AU3!.
    const stub = Buffer.from(AU3_CONTAINER_MAGIC);
    stub.write("XXXX", 16, "latin1");
    expect(readAu3Subtype(Buffer.concat([stub, Buffer.from("EA06")]))).toBe(
      undefined,
    );
    expect(readAu3Subtype(AU3_CONTAINER_MAGIC)).toBe(undefined);
  });
});
