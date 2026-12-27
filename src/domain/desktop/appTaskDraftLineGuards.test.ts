import { describe, expect, it } from "vitest";

import {
  draftFile,
  draftOf,
  passing,
  statePath,
} from "./appTaskDraft.fixture.js";
import { textView } from "./stateFormats.js";

const FILE = "Documents/trip.txt";
const xmlNode = '<node TEXT="C:\\work\\" CREATED="1793955250671"/>';
const entMap = '<!DOCTYPE map [<!ENTITY title "Map">]>\n<map>\n';

const expectedPresentLine = (line: string) => ({
  kind: "lines_present",
  file: FILE,
  lines: [line],
});

const lines = (...added: string[]) =>
  [
    "# Weekend Trip",
    'topic TEXT="Packing" ID="ID_1965352635"',
    'topic TEXT="Sleeping bags" ID="ID_1227863932" CREATED="1793955122470"',
    ...added,
    "</topic>",
    "</map>",
  ].join("\n");

const drafted = (before: string, after: string) =>
  draftFile(FILE, "text", textView(before), textView(after));

const passingLines = (file: ReturnType<typeof drafted>, text: string) =>
  passing(FILE, textView(text), file.suggested, "text");

describe("draftTaskFiles for lines holding values the app generates", () => {
  it("checks a reference number in ordinary text", () => {
    const line = "Reference: ABC_123456";
    const file = drafted("# Instructions", `# Instructions\n${line}`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
    expect(passingLines(file, "# Instructions\nReference: WRONG")).toEqual([
      false,
    ]);
  });
  it("keeps an unquoted assignment in ordinary prose exact", () => {
    const line = "Set created=2025550123 and save";
    const file = drafted("# Instructions", `# Instructions\n${line}`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
    expect(
      passingLines(file, "# Instructions\nSet created=WRONG and save"),
    ).toEqual([false]);
  });
  it("keeps assignment-like text quoted in a translation", () => {
    const translation = 'msgstr "Set created=2025550123 and save"';
    const file = drafted(lines(), lines(translation));
    expect(file.suggested).toEqual([expectedPresentLine(translation)]);
  });

  it("keeps quoted ID-like text exact", () => {
    const line = 'msgstr "Enter ID_329023692"';
    const file = drafted('msgid "Enter"', `msgid "Enter"\n${line}`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
    expect(passingLines(file, 'msgid "Enter"\nmsgstr "Enter WRONG"')).toEqual([
      false,
    ]);
  });

  it("keeps an escaped quote inside ordinary text", () => {
    const translation = 'msgstr "Set \\\"created=2025550123 and save"';
    const file = drafted('msgid "Hello"', `msgid "Hello"\n${translation}`);
    expect(file.suggested).toEqual([expectedPresentLine(translation)]);
  });
});

describe("draftTaskFiles for XML text views", () => {
  it("checks an XML text fallback without freezing a timestamp after a literal backslash", () => {
    const node = (time: string) =>
      `<node TEXT="C:\\work\\" CREATED="${time}"/>`;
    const before = `${entMap}</map>`;
    const after = `${entMap}${node("1793955250671")}\n</map>`;
    const file = drafted(before, after);
    const results = passingLines(
      file,
      `${entMap}${node("1793955259999")}\n</map>`,
    );
    expect(file.suggested).toEqual([
      expect.objectContaining({
        kind: "line_count",
        contains: '<node TEXT="C:\\work\\" CREATED="',
      }),
    ]);
    expect(results).toEqual([true]);
  });

  it("keeps quoted CDATA as an exact requested line", () => {
    const line =
      '<text><![CDATA[msgstr "Set \\\"created=2025550123 and save"]]></text>';
    const file = drafted(`${entMap}</map>`, `${entMap}${line}\n</map>`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
    const altered = line.replace("2025550123", "WRONG");
    const results = passingLines(file, `${entMap}${altered}\n</map>`);
    expect(results).toEqual([false]);
  });

  it("keeps requested text inside a multiline XML attribute exact", () => {
    const text = 'created=2025550123 and save"/>';
    const file = drafted(
      `${entMap}</map>`,
      `${entMap}<node TEXT="Set\n${text}\n</map>`,
    );
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "lines_present",
          lines: expect.arrayContaining([text]),
        }),
      ]),
    );
    const result = passingLines(
      file,
      `${entMap}<node TEXT="Set\n${text.replace("2025550123", "WRONG")}\n</map>`,
    );
    expect(result.some((passed) => !passed)).toBe(true);
  });

  it("recognizes an attribute on a later line of an XML tag", () => {
    const opening = '<!DOCTYPE map [<!ENTITY title "Map">]>\n<map>\n<node\n';
    const attribute = 'TEXT="C:\\work\\" CREATED="1793955250671"/>';
    const file = drafted(`${opening}</map>`, `${opening}${attribute}\n</map>`);
    expect(file.suggested).toEqual([
      expect.objectContaining({
        kind: "line_count",
        contains: 'TEXT="C:\\work\\" CREATED="',
      }),
    ]);
  });
});

describe("draftTaskFiles for markup boundaries and incomplete XML", () => {
  it("keeps quoted text after a Markdown autolink", () => {
    const line =
      '<https://example.test> msgstr "Set \\\"created=2025550123 and save"';
    const file = drafted("# Note", `# Note\n${line}`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
  });

  it("recognizes attributes after a comment inside the DTD", () => {
    const opening = "<!DOCTYPE map [<!-- author's note -->]>\n<map>\n";
    const file = drafted(`${opening}</map>`, `${opening}${xmlNode}\n</map>`);
    expect(file.suggested).toEqual([
      expect.objectContaining({
        kind: "line_count",
        contains: '<node TEXT="C:\\work\\" CREATED="',
      }),
    ]);
  });

  it("counts repeated new lines even when one is inside an XML comment", () => {
    const file = drafted(
      `${entMap}</map>`,
      `${entMap}<!--\n${xmlNode}\n-->\n${xmlNode}\n</map>`,
    );
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "line_count",
          contains: '<node TEXT="C:\\work\\" CREATED="',
          equals: 2,
        }),
      ]),
    );
    const results = passingLines(
      file,
      `${entMap}<!--\n${xmlNode}\n-->\n</map>`,
    );
    expect(results.some((passed) => !passed)).toBe(true);
  });

  it("does not guess attribute boundaries when the XML syntax reader cannot finish", () => {
    const opening = '<!DOCTYPE map [<!ENTITY title "Map">]>\n<map>&title;\n';
    const file = drafted(`${opening}</map>`, `${opening}${xmlNode}\n</map>`);
    expect(file.suggested).toEqual([]);
    expect(file.notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "read_as_text",
          message: expect.stringContaining("could not locate XML attributes"),
        }),
      ]),
    );
  });
});

describe("draftTaskFiles for added lines", () => {
  it("rejects missing or extra copies of a newly recorded expense", () => {
    const file = "Documents/budget.csv";
    const header = "date,item,amount";
    const coffee = "2026-12-26,coffee,5";
    const taxi = "2026-12-26,taxi,20";
    const ledger = (...rows: string[]) =>
      textView([header, ...rows].join("\r\n"));
    const after = ledger(coffee, taxi, coffee);
    const { suggested, guards } = draftFile(file, "text", ledger(), after);
    const accepts = (view: ReturnType<typeof ledger>) =>
      passing(file, view, [...suggested, ...guards], "text").every(Boolean);
    expect(accepts(ledger(coffee, taxi))).toBe(false);
    expect(accepts(ledger(coffee, taxi, coffee, coffee))).toBe(false);
    expect(accepts(ledger(coffee, coffee))).toBe(false);
    expect(accepts(after)).toBe(true);
    expect(suggested).toEqual([
      { kind: "lines_present", file, lines: [taxi] },
      { kind: "line_count", file, exact: coffee, equals: 2 },
    ]);
  });

  it("keeps all new lines and the removal check when counts fill the draft", () => {
    const rows = Array.from(
      { length: 10 },
      (_, index) => `item ${String(index)}`,
    );
    const after = [...rows, ...rows].join("\n");
    const file = drafted("old", after);
    expect(
      passingLines(file, after.slice(after.indexOf("\n") + 1)).every(Boolean),
    ).toBe(false);
    expect(passingLines(file, after).every(Boolean)).toBe(true);
    expect(passingLines(file, `old\n${after}`).every(Boolean)).toBe(false);
    for (const row of rows) {
      const missing = rows.filter((line) => line !== row);
      expect(
        passingLines(file, [...missing, ...missing].join("\n")).every(Boolean),
      ).toBe(false);
    }
  });

  it("checks repeated text in a newly created file alongside file presence", () => {
    const [created] = draftOf({
      [FILE]: statePath("document", "text", null, textView("晚餐\n晚餐")),
    });
    expect(created?.suggested).toEqual([
      { kind: "file_present", file: FILE },
      { kind: "line_count", file: FILE, exact: "晚餐", equals: 2 },
    ]);
  });

  it("recognizes Unicode XML names before a malformed closing tag", () => {
    const opening = "<máp>\n";
    const file = drafted(`${opening}</máp>`, `${opening}${xmlNode}\n</wrong>`);
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "line_count",
          contains: '<node TEXT="C:\\work\\" CREATED="',
        }),
      ]),
    );
  });

  it("requires the exact caller-supplied UUID in ordinary text", () => {
    const line = "Tracking id: 123e4567-e89b-12d3-a456-426614174000";
    const file = drafted("# Notes", `# Notes\n${line}`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
    const results = passingLines(file, "# Notes\nTracking id: WRONG");
    expect(results).toEqual([false]);
  });

  it("retains parsed attribute positions before a malformed closing tag", () => {
    const opening = "<map>\n";
    const file = drafted(`${opening}</map>`, `${opening}${xmlNode}\n</wrong>`);
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "line_count",
          contains: '<node TEXT="C:\\work\\" CREATED="',
        }),
      ]),
    );
  });

  it.each([
    "https://example.test",
    "ada@example.test",
    "mailto:ada@example.test",
  ])("keeps ordinary Markdown that begins with an autolink %s", (link) => {
    const opening = `<${link}>\n`;
    const line = 'msgstr "Set \\\"created=2025550123 and save"';
    const file = drafted(opening, `${opening}${line}`);
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
  });

  it("keeps long ordinary text as a whole line", () => {
    const text = `msgstr "${"ordinary words ".repeat(3000)}"`;
    const file = drafted(lines(), lines(text));
    expect(file.suggested).toEqual([expectedPresentLine(text)]);
  });
  it("keeps assignment-like text exact when no XML structure identifies metadata", () => {
    const phone = 'topic TEXT="Call 2025550123"';
    const timed = 'topic TEXT="Water filter" CREATED="1793955250671"';
    const file = drafted(lines(), lines(phone, timed));
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "lines_present",
          lines: [phone, timed],
        }),
      ]),
    );
  });
  it("keeps a non-XML line with ID-like assignments exact", () => {
    const file = drafted(
      lines(),
      lines(
        'topic TEXT="Water filter" ID="ID_329023692" CREATED="1793955250671" MODIFIED="1793955252979"',
      ),
    );

    expect(file.suggested).toEqual([
      {
        kind: "lines_present",
        file: FILE,
        lines: [
          'topic TEXT="Water filter" ID="ID_329023692" CREATED="1793955250671" MODIFIED="1793955252979"',
        ],
      },
    ]);
    expect(file.notes).toEqual([]);
  });

  it("keeps an ID-like token without a generated ID field", () => {
    const line = "ID_329023692 1793955250671";
    const file = drafted(lines(), lines(line));
    expect(file.suggested).toEqual([expectedPresentLine(line)]);
  });

  it("guards a kept line beside a new one, never a lone closing tag any such file holds", () => {
    const file = drafted(lines(), lines("Water filter"));

    expect(file.guards).toEqual([
      {
        kind: "lines_present",
        file: FILE,
        lines: [
          'topic TEXT="Packing" ID="ID_1965352635"',
          'topic TEXT="Sleeping bags" ID="ID_1227863932" CREATED="1793955122470"',
        ],
      },
    ]);
  });
});

describe("draftTaskFiles for lines added to a text file longer than its view", () => {
  it("uses presence when only the start of a repeated addition was read", () => {
    const before = textView("header");
    const after = textView("header\ncoffee\ncoffee\ncoffee");
    const partial = {
      lines: ["header", "coffee", "coffee"],
      truncated: true,
      line_count: 4,
    };
    const file = draftFile(FILE, "text", before, partial);
    expect(file.suggested).toEqual([expectedPresentLine("coffee")]);
    expect(passing(FILE, after, file.suggested, "text")).toEqual([true]);
  });

  it("counts no lines a view cut short, since a count there is undecided", () => {
    const long = (...added: string[]) =>
      [
        ...added,
        ...Array.from({ length: 5001 }, (_, index) => `line ${String(index)}`),
      ].join("\n");

    const file = drafted(
      long(),
      long(
        'topic TEXT="Water filter" ID="ID_329023692" CREATED="1793955250671"',
      ),
    );

    expect(file.change).toMatchObject({ complete: false });
    expect(file.suggested.map(({ kind }) => kind)).not.toContain("line_count");
  });
});

describe("draftTaskFiles guards of a document of commands and text, as LyX saves one", () => {
  const report = (heading: string) =>
    [
      "\\begin_body",
      "",
      "\\begin_layout Section",
      "Introduction",
      "\\end_layout",
      "",
      "\\begin_layout Standard",
      "This report summarises the spring season.",
      "\\end_layout",
      "",
      "\\begin_layout Section",
      heading,
      "\\end_layout",
      "",
      "\\begin_layout Standard",
      "Volunteers spread compost in early March.",
      "\\end_layout",
      "",
      "\\begin_layout Section",
      "Harvest Results",
      "\\end_layout",
      "",
      "\\end_body",
    ].join("\n");
  const doc = (heading: string) => {
    const view = textView(report(heading));
    return { view, file: "Documents/garden-report.lyx" };
  };

  it("guards the other headings the same command opens, never a command line or one every section repeats", () => {
    const [seed, end] = [doc("Soil Preperation"), doc("Soil Preparation")];
    const [file] = draftOf({
      [seed.file]: statePath("document", "text", seed.view, end.view),
    });

    expect(file?.suggested).toEqual([
      { kind: "lines_present", file: seed.file, lines: ["Soil Preparation"] },
      { kind: "lines_absent", file: seed.file, lines: ["Soil Preperation"] },
    ]);
    expect(file?.guards).toEqual([
      {
        kind: "lines_present",
        file: seed.file,
        lines: ["Introduction", "Harvest Results"],
      },
    ]);
  });
});

describe("draftTaskFiles guards of lines with no text of their own", () => {
  it("guards a text file's nearest lines with words, never a key alone, as a RedNotebook day's `24:`, nor a tag alone, as `<fonts>`", () => {
    const journal = (twentieth: string) =>
      [
        "20:",
        "  text: Repotted the basil and the rosemary on the balcony. The rosemary roots had",
        `    circled the whole pot.${twentieth}`,
        "24:",
        "  text: Cycled to the farmers market with Priya.",
        "<fonts>",
        "</fonts>",
      ].join("\n");
    const file = ".rednotebook/data/2026-10.txt";
    const [drafted] = draftOf({
      [file]: statePath(
        "application_state",
        "text",
        textView(journal("")),
        textView(journal(" Moved the rosemary to the sunny corner.")),
      ),
    });

    expect(drafted?.guards).toEqual([
      {
        kind: "lines_present",
        file,
        lines: [
          "  text: Repotted the basil and the rosemary on the balcony. The rosemary roots had",
          "  text: Cycled to the farmers market with Priya.",
        ],
      },
    ]);
  });
});

describe("draftTaskFiles for the app's log beside its journal", () => {
  it("drafts a changed unselected conversation history in app state", () => {
    const [file] = draftOf({
      ".config/app/history.log": statePath(
        "application_state",
        "text",
        textView("Ada: Hello"),
        textView("Ada: Hello\nLin: Welcome"),
      ),
    });
    expect(file?.suggested).toContainEqual({
      kind: "lines_present",
      file: ".config/app/history.log",
      lines: ["Lin: Welcome"],
    });
  });

  it("drafts an app log and notes a text file that opens like XML but is not", () => {
    const lines = (...text: string[]) => textView(text.join("\n"));
    const files = draftOf({
      ".rednotebook/data/2026-10.txt": statePath(
        "application_state",
        "text",
        lines("20:", "  text: Repotted the basil."),
        lines("20:", "  text: Repotted the basil. Moved the rosemary."),
      ),
      ".rednotebook/rednotebook.log": statePath(
        "application_state",
        "text",
        lines("2026-11-06 15:11:21,847 DEBUG    Cloud updated"),
        lines(
          "2026-11-06 15:11:21,847 DEBUG    Cloud updated",
          "2026-11-06 15:11:50,559 INFO     Wrote file /home/user/.rednotebook/data/2026-10.txt",
        ),
      ),
      ".config/app/state.xml": statePath(
        "application_state",
        "text",
        lines("<!DOCTYPE state [<!ENTITY e 'x'>]>", "<state>&e;</state>"),
        lines("<!DOCTYPE state [<!ENTITY e 'x'>]>", "<state>&e;!</state>"),
      ),
    });

    const byFile = new Map(files.map((file) => [file.file, file]));
    expect(
      byFile.get(".rednotebook/rednotebook.log")?.suggested.length ?? 0,
    ).toBeGreaterThan(0);
    expect(
      byFile.get(".rednotebook/data/2026-10.txt")?.suggested.length ?? 0,
    ).toBeGreaterThan(0);
    expect(
      byFile.get(".config/app/state.xml")?.notes.map(({ code }) => code),
    ).toEqual(["read_as_text"]);
  });

  it("drafts a log the caller selected, and does not call a quoted bracket an entity subset", () => {
    const lines = (...text: string[]) => textView(text.join("\n"));
    const selected = {
      ...statePath(
        "application_state",
        "text",
        lines("opened"),
        lines("opened", "saved"),
      ),
      reasons: ["selected_path" as const],
    };
    const logged = draftOf({ ".config/app/notes.log": selected }, [
      ".config/app/notes.log",
    ]);
    const noted = draftOf({
      "Documents/state.txt": statePath(
        "document",
        "text",
        lines('<!DOCTYPE state SYSTEM "state[1].dtd">', "<state/>"),
        lines('<!DOCTYPE state SYSTEM "state[1].dtd">', "<state>saved</state>"),
      ),
    });

    expect(logged[0]?.file).toBe(".config/app/notes.log");
    expect(logged[0]?.suggested.length ?? 0).toBeGreaterThan(0);
    expect(
      noted[0]?.notes.some((note) => note.message.includes("internal subset")),
    ).toBe(false);
  });
});

describe("draftTaskFiles for a lock the export leaves out of a state directory", () => {
  it("drafts no check or guard on a lock directly in a state directory, which the export leaves out of the seed", () => {
    const [lock] = draftOf(
      {
        ".config/notes/sync.lock": statePath(
          "application_state",
          "text",
          textView("pid 1\n"),
          textView("pid 2\n"),
        ),
      },
      [],
      [".config/notes"],
    );

    expect(lock).toMatchObject({
      file: ".config/notes/sync.lock",
      suggested: [],
      guards: [],
    });
  });
});

describe("draftTaskFiles guards of a line-keyed catalogue, as Poedit saves one", () => {
  it("guards the other records' lines of the changed line's keyword, never its own record's source reference or msgid", () => {
    const entry = (line: number, msgid: string, msgstr: string) => [
      `#: argparse.py:${String(line)}`,
      `msgid "${msgid}"`,
      `msgstr "${msgstr}"`,
      "",
    ];
    const catalogue = (fixed: string) =>
      [
        ...entry(1811, "positional arguments", "arguments positionnels"),
        ...entry(1858, "cannot have multiple subparser arguments", ""),
        ...entry(2249, "expected one argument", fixed),
        ...entry(
          2250,
          "expected at most one argument",
          "au plus un argument attendu",
        ),
        ...entry(2312, "ambiguous option", ""),
      ].join("\n");
    const file = "Documents/fr.po";
    const [drafted] = draftOf({
      [file]: statePath(
        "document",
        "text",
        textView(catalogue("un argument inattendu")),
        textView(catalogue("un argument attendu")),
      ),
    });

    expect(drafted?.guards).toEqual([
      {
        kind: "lines_present",
        file,
        lines: [
          'msgstr "arguments positionnels"',
          'msgstr "au plus un argument attendu"',
        ],
      },
    ]);
  });
});
