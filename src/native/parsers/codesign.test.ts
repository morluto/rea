import { describe, expect, it } from "vitest";
import { parseCodeSignature } from "./codesign.js";

const EXECUTABLE = "/fixture/program";
const FORMAT = "Format=Mach-O thin (arm64)";
const DIRECTORY =
  "CodeDirectory v=20400 size=629 flags=0x2(adhoc) hashes=2+2 location=embedded";
const CDHASH = "b0c72d79650c340b72abf4e62005c32f82a37b5e";
const NO_CODE_DIRECTORY =
  "codesign printed no CodeDirectory line REA could read; its version, flags and slot counts are unknown.";
const IMITATED =
  "Line breaks in the signing identifier, a certificate name or the team identifier imitate codesign's own lines; values REA cannot tell apart from them are null or empty.";

const inspect = ({
  identifier = "com.example.program",
  directory = DIRECTORY,
  algorithms = "sha256",
  signature = "Signature=adhoc",
  team = "not set",
  requirements = null as string | null,
} = {}) =>
  parseCodeSignature(
    [
      `Executable=${EXECUTABLE}`,
      `Identifier=${identifier}`,
      FORMAT,
      directory,
      `Hash choices=${algorithms}`,
      `CDHash=${CDHASH}`,
      signature,
      "Info.plist=not bound",
      `TeamIdentifier=${team}`,
      "Sealed Resources=none",
      "Internal requirements count=0 size=12",
      "",
    ].join("\n"),
    false,
    [EXECUTABLE],
    requirements,
  );

describe("CodeDirectory facts codesign displays", () => {
  it.each([
    {
      name: "an untouched clang output",
      line: "v=20400 size=255 flags=0x20002(adhoc,linker-signed) hashes=5+0 location=embedded",
      flags: "0x20002",
      flag_names: ["adhoc", "linker-signed"],
      code_slots: 5,
      special_slots: 0,
    },
    {
      name: "the operating system's /bin/ls",
      line: "v=20400 size=325 flags=0x0(none) hashes=5+2 location=embedded\nPlatform identifier=26",
      flags: "0x0",
      flag_names: [],
      code_slots: 5,
      platform_identifier: 26,
    },
    {
      name: "a flag name REA has no bit for",
      line: "v=20400 size=261 flags=0x40002(adhoc,future) hashes=2+2 location=embedded",
      flags: "0x40002",
      flag_names: ["adhoc", "future"],
      unknown_flags: "0x40000",
    },
    {
      name: "every flag bit",
      line: "v=20400 size=234 flags=0xffffffff(host,adhoc,hard,kill,expires,restrict,enforcement,library-validation,runtime,linker-signed,???) hashes=2+2 location=embedded",
      flags: "0xffffffff",
      flag_names: [
        "host",
        "adhoc",
        "hard",
        "kill",
        "expires",
        "restrict",
        "enforcement",
        "library-validation",
        "runtime",
        "linker-signed",
      ],
      unknown_flags: "0xfffcc0fc",
    },
  ])("reads $name", ({ name: _name, line, ...facts }) => {
    const parsed = inspect({ directory: `CodeDirectory ${line}` });
    expect(parsed.code_directory).toEqual({
      version: "0x20400",
      unknown_flags: "0x0",
      code_slots: 2,
      special_slots: 2,
      platform_identifier: null,
      ...facts,
    });
    expect(parsed.hardened_runtime).toBe(line.includes("runtime"));
    expect(parsed.limitations).toEqual([]);
  });

  it.each([
    ["v=zz size=1 flags=runtime hashes=2", "version, flags, slot counts"],
    ["v=20500 flags=0x1ffffffff(runtime) hashes=2+-1", "flags, slot counts"],
    ["v=20500 size=1 flags=0x10000(runtime", "flags, slot counts"],
  ])("keeps unreadable values unknown in %j", (line, unread) => {
    const parsed = inspect({ directory: `CodeDirectory ${line}` });
    expect(parsed.code_directory).toEqual({
      version: unread.startsWith("version") ? null : "0x20500",
      flags: null,
      flag_names: null,
      unknown_flags: null,
      code_slots: null,
      special_slots: null,
      platform_identifier: null,
    });
    expect(parsed.hardened_runtime).toBeNull();
    expect(parsed.limitations).toEqual([
      `codesign printed a CodeDirectory line whose ${unread} could not be read; those values are unknown.`,
    ]);
  });

  it("distinguishes a missing CodeDirectory line from an unsigned file", () => {
    expect(inspect({ directory: "Page size=4096" })).toMatchObject({
      code_directory: null,
      limitations: [NO_CODE_DIRECTORY],
    });
    expect(parseCodeSignature("", true)).toMatchObject({
      code_directory: null,
      requirements: null,
      limitations: ["Artifact is not signed."],
    });
  });

  it("reads no signature values from the name of an unsigned file", () => {
    const name = [
      "tool",
      "Identifier=com.example.named",
      "Format=Mach-O thin (arm64)",
      "CodeDirectory v=20400 size=1 flags=0x10000(runtime) hashes=2+2 location=embedded",
      "Hash choices=sha256",
      `CDHash=${CDHASH}`,
      "Authority=Named Authority",
      "Timestamp=1 Jan 2026 at 00:00:00",
      "TeamIdentifier=NAMED00000",
      "end",
    ].join("\n");
    expect(
      parseCodeSignature(
        `/tmp/${name}: code object is not signed at all\n`,
        true,
        [`/tmp/${name}`],
        'designated => identifier "com.example.named"\n',
      ),
    ).toStrictEqual(parseCodeSignature("", true));
  });

  it("says which CodeDirectory it describes when a file has several", () => {
    expect(inspect({ algorithms: "sha1,sha256" }).limitations).toEqual([
      "The signature has one CodeDirectory per hash algorithm (sha1, sha256); code_directory describes only the one codesign displays, whose hash is in cdhashes.",
    ]);
  });
});

describe("text the signer controls", () => {
  const signature =
    "Signature size=8987\nAuthority=Developer ID Application: Example (ABCDE12345)\nAuthority=Apple Root CA\nTimestamp=Oct 27, 2026 at 8:37:55 PM";
  const signer = {
    authorities: [
      "Developer ID Application: Example (ABCDE12345)",
      "Apple Root CA",
    ],
    timestamp: "Oct 27, 2026 at 8:37:55 PM",
  };
  const forgedFacts = "Timestamp=forged\nCDHash=00\nHash choices=sha1,sha256";
  const forged = `Authority=Forged\n${forgedFacts}`;
  const forgedDirectory = DIRECTORY.replace("0x2(adhoc)", "0x10000(runtime)");
  const ambiguous = `X\n${FORMAT}\n${forgedDirectory}\n${forged}`;
  const facts = {
    identifier: "com.example.program",
    format: "Mach-O thin (arm64)",
    cdhashes: [CDHASH],
    hash_algorithms: ["sha256"],
    code_directory: { flag_names: ["adhoc"], platform_identifier: null },
    hardened_runtime: false,
    authorities: [],
    timestamp: null,
    team_identifier: null,
  };

  it.each([
    {
      name: "a Developer ID signature",
      input: { signature, team: "ABCDE12345" },
      expected: { ...signer, team_identifier: "ABCDE12345" },
    },
    {
      name: "a signing time that is not a secure timestamp",
      input: {
        signature: `Signature size=1\nAuthority=A\n${forgedFacts}\nSigned Time=Dec 22, 2026`,
        team: "ABCDE12345",
      },
      expected: { authorities: ["A"], team_identifier: "ABCDE12345" },
    },
    {
      name: "a CodeDirectory line in the signing identifier",
      input: { identifier: `X\n${forgedDirectory}\n${forged}` },
      expected: { identifier: `X\n${forgedDirectory}\n${forged}` },
    },
  ])("reads $name", ({ input, expected }) => {
    expect(inspect(input)).toMatchObject({
      ...facts,
      ...expected,
      limitations: [],
    });
  });

  it.each([
    {
      name: "a team identifier on an ad hoc signature",
      input: {
        team: `X\n${forged}\nFormat=Mach-O universal (x86_64 arm64)\nPlatform identifier=26`,
      },
      expected: {},
    },
    {
      name: "a team identifier beside real certificates",
      input: { signature, team: `X\n${forged}` },
      expected: signer,
    },
    {
      name: "a certificate name that adds a team identifier",
      input: {
        signature: `Signature size=1\nAuthority=A\n${forged}\nTeamIdentifier=X\nSigned Time=Dec 22, 2026`,
        team: "ABCDE12345",
      },
      expected: {},
    },
  ])("separates codesign's facts from $name", ({ input, expected }) => {
    expect(inspect(input)).toMatchObject({
      ...facts,
      ...expected,
      limitations: [IMITATED],
    });
  });

  it.each([
    ["signing identifier", { identifier: ambiguous }],
    ["team identifier", { team: ambiguous }],
  ])("reports no facts it cannot tell from those in a %s", (_name, input) => {
    expect(inspect(input)).toMatchObject({
      ...facts,
      signed: true,
      identifier: null,
      format: null,
      cdhashes: [],
      hash_algorithms: [],
      code_directory: null,
      hardened_runtime: null,
      limitations: [IMITATED, NO_CODE_DIRECTORY],
    });
  });
});

describe("requirement set codesign -r- writes", () => {
  it.each([
    {
      name: "marks a synthesized requirement implied",
      output: '# designated => cdhash H"7a0b74915d23430c"\n',
      expected: [["designated", "implied", 'cdhash H"7a0b74915d23430c"']],
    },
    {
      name: "keeps an embedded requirement beside an implied designated one",
      output: 'library => anchor apple\n# designated => cdhash H"9f3496f7"\n',
      expected: [
        ["library", "explicit", "anchor apple"],
        ["designated", "implied", 'cdhash H"9f3496f7"'],
      ],
    },
    {
      name: "keeps types and opcodes codesign does not name as printed",
      output:
        "/*unknown type*/ 99 => identifier a\nlibrary => OPCODE 99 NOT UNDERSTOOD (ending print)\ndesignated => identifier d\n",
      expected: [
        ["/*unknown type*/ 99", "explicit", "identifier a"],
        ["library", "explicit", "OPCODE 99 NOT UNDERSTOOD (ending print)"],
        ["designated", "explicit", "identifier d"],
      ],
    },
    {
      name: "does not read requirements out of quoted text",
      output:
        'host => identifier "x\ndesignated => identifier forged"\ndesignated => identifier "a\\"\nlibrary => never"\n',
      expected: [
        ["host", "explicit", 'identifier "x\ndesignated => identifier forged"'],
        ["designated", "explicit", 'identifier "a\\"\nlibrary => never"'],
      ],
    },
    {
      name: "selects the first of two designated requirements",
      output:
        "designated => identifier first\ndesignated => identifier second\n",
      expected: [
        ["designated", "explicit", "identifier first"],
        ["designated", "explicit", "identifier second"],
      ],
    },
    { name: "reports an empty set", output: "", expected: [] },
  ])("$name", ({ output, expected }) => {
    expect(inspect({ requirements: output })).toMatchObject({
      designated_requirement:
        expected.find(([type]) => type === "designated")?.[2] ?? null,
      requirements: expected.map(([type, origin, text]) => ({
        type,
        origin,
        text,
      })),
      limitations: [],
    });
  });

  it.each(["designated => ", 'designated => identifier "cut', "anchor apple"])(
    "keeps the readable requirements and reports unreadable text %j",
    (unreadable) => {
      expect(
        inspect({ requirements: `host => anchor apple\n${unreadable}` }),
      ).toMatchObject({
        designated_requirement: null,
        requirements: [
          { type: "host", origin: "explicit", text: "anchor apple" },
        ],
        limitations: [
          "codesign printed requirement text REA could not read; the requirement set is incomplete.",
        ],
      });
    },
  );
});
