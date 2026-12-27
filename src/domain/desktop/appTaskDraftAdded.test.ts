import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import {
  attributeChecks,
  withSiblingCache,
  type AddedContext,
} from "./appTaskDraftAdded.js";
import { evaluateTaskChecks } from "./appTaskChecks.js";
import {
  draftOf,
  passing,
  statePath,
  xml,
  xmlDraft,
} from "./appTaskDraft.fixture.js";
import { withPointerCache } from "./viewPointer.js";

const FILE = "Documents/doc.xml";

it("checks clean and partially noisy fields of the same added record", () => {
  const before = '<doc><record id="old"><title>Old</title></record></doc>';
  const after =
    '<doc><record id="old"><title>Old</title></record><record id="new"><title>Shopping</title><details><name>Water filter</name><modified>1793870600</modified></details></record></doc>';
  const checks = xmlDraft(before, after).suggested;
  expect(checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "Shopping" }),
      expect.objectContaining({ kind: "text_contains", value: "Water filter" }),
    ]),
  );
  expect(
    passing(FILE, xml(after.replace("1793870600", "1793870700")), checks).every(
      Boolean,
    ),
  ).toBe(true);
  expect(
    passing(
      FILE,
      xml(after.replace("Water filter", "Wrong item")),
      checks,
    ).every(Boolean),
  ).toBe(false);
});

it("does not include a sibling generated UUID when a record field changes", () => {
  const before =
    '<doc><record id="one"><value>Old text</value><session>123e4567-e89b-12d3-a456-426614174000</session></record></doc>';
  const after = before.replace("Old text", "New text");
  const later = after.replace(
    "123e4567-e89b-12d3-a456-426614174000",
    "123e4567-e89b-12d3-a456-426614174001",
  );
  const checks = xmlDraft(before, after).suggested;
  expect(checks.length).toBeGreaterThan(0);
  expect(JSON.stringify(checks)).not.toContain(
    "123e4567-e89b-12d3-a456-426614174000",
  );
  expect(passing(FILE, xml(later), checks).every(Boolean)).toBe(true);
});

it("keeps a nested phone number that resembles an epoch timestamp", () => {
  const before =
    '<doc><contact name="old"><phone><country>+1</country><number>2125550100</number></phone></contact></doc>';
  const after =
    '<doc><contact name="old"><phone><country>+1</country><number>2125550100</number></phone></contact><contact name="new"><phone><country>+1</country><number>2025550123</number></phone></contact></doc>';
  const file = xmlDraft(before, after);
  expect(file.suggested).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "+12025550123" }),
    ]),
  );
});

it("keeps epoch-shaped phone fields and attributes while treating saved metadata as volatile", () => {
  const before =
    '<doc><contact name="old" phone="2125550100"><phone>2125550100</phone></contact><meta saved="1793870500"/></doc>';
  const after =
    '<doc><contact name="old" phone="2125550100"><phone>2125550100</phone></contact><contact name="new" phone="2025550123"><phone>2025550123</phone></contact><meta saved="1793870600"/></doc>';
  const file = xmlDraft(before, after);
  expect(
    file.suggested.filter(
      (check) => "value" in check && check.value === "2025550123",
    ),
  ).not.toHaveLength(0);
  expect(file.values).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        note: "volatile",
        pointer: expect.stringContaining("/attributes/saved"),
      }),
    ]),
  );
});

it("treats a changed epoch-shaped phone field as an edit", () => {
  const file = xmlDraft(
    "<doc><phone>2125550100</phone></doc>",
    "<doc><phone>2025550123</phone></doc>",
  );
  expect(file.suggested.length).toBeGreaterThan(0);
  expect(file.values.every(({ note }) => note !== "volatile")).toBe(true);
});

it("keeps authored attributes distinct from selector text and reports the text boundary", () => {
  const before = '<doc><item name="old" note="old"/></doc>';
  const oversized = "x".repeat(2_001);
  const after = `<doc><item name="old" note="old"/><item name="Project[@wording=old" note="${oversized}" wording="edited"/></doc>`;
  const file = xmlDraft(before, after);
  expect(
    file.suggested.some(
      (check) =>
        "pointer" in check && check.pointer.endsWith("/attributes/note"),
    ),
  ).toBe(false);
  expect(file.suggested).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "value_equals",
        pointer: expect.stringContaining("/attributes/wording"),
        value: "edited",
      }),
    ]),
  );
  const wording = file.suggested.filter(
    (check) =>
      "pointer" in check && check.pointer.endsWith("/attributes/wording"),
  );
  expect(passing(FILE, xml(after), wording)).toEqual([true]);
  expect(
    passing(
      FILE,
      xml(after.replace('wording="edited"', 'wording="wrong"')),
      wording,
    ),
  ).toEqual([false]);
  expect(file.notes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "long_text",
        pointers: expect.arrayContaining([
          expect.stringContaining("/attributes/note"),
        ]),
      }),
    ]),
  );
});

it.each([2_000, 2_001])(
  "keeps shorter field text and reports any omitted %i-character save-time fragment",
  (length) => {
    const before =
      '<doc><record id="old"><details>Before</details></record></doc>';
    const tail = "n".repeat(length);
    const record = `<record id="new"><title>Shopping</title><details>Water filter<modified>2026-11-07T10:12:00Z</modified>${tail}</details></record>`;
    const after = before.replace("</doc>", `${record}</doc>`);
    const file = xmlDraft(before, after);
    const fragments = file.suggested.filter(
      (check) => check.kind === "text_contains",
    );
    expect(fragments.map(({ value }) => value)).toEqual(
      length === 2_000 ? ["Water filter", tail] : ["Water filter"],
    );
    expect(
      passing(
        FILE,
        xml(after.replace("2026-11-07T10:12:00Z", "2026-11-08T10:12:00Z")),
        fragments,
      ),
    ).toEqual(fragments.map(() => true));
    expect(passing(FILE, xml(before), fragments)).toEqual(
      fragments.map(() => false),
    );
    const omission = file.notes.find(({ code }) => code === "long_text");
    if (length === 2_000) expect(omission).toBeUndefined();
    else
      expect(omission).toMatchObject({
        pointers: expect.arrayContaining([
          expect.stringMatching(/\/children\/\[name=details\]$/u),
        ]),
      });
  },
);

describe("draftTaskFiles for elements no attribute names", () => {
  const score = (title: string, composer: string, styled = true) => {
    const text = (style: string, value: string) =>
      `<Text>${styled ? `<style>${style}</style>` : ""}<text>${value}</text></Text>`;
    return `<museScore><Score><Staff><VBox><height>10</height>${text("Title", title)}${text("Composer", composer)}</VBox><Measure><Chord>C</Chord></Measure></Staff></Score></museScore>`;
  };
  const FRAME =
    "/root/children/[name=Score]/children/[name=Staff]/children/[name=VBox]";

  it("checks the whole text of the nearest ancestor its tag names, within three levels", () => {
    const before = score("Morning Song", "Theo Ashby", false);
    const after = score("Evening Lullaby", "Clara Hollis", false);

    const file = xmlDraft(before, after);

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer: FRAME,
        value: "10Evening LullabyClara Hollis",
      },
    ]);
    expect(passing(FILE, xml(before), file.suggested)).toEqual([false]);
    expect(passing(FILE, xml(after), file.suggested)).toEqual([true]);
  });

  it("checks each text by the child that names it, as MuseScore's by its style, rather than the frame's whole text", () => {
    const before = score("Morning Song", "Theo Ashby");
    const after = score("Evening Lullaby", "Clara Hollis");

    const file = xmlDraft(before, after);

    expect(file.suggested).toEqual(
      [
        ["Title", "Evening Lullaby"],
        ["Composer", "Clara Hollis"],
      ].map(([style, value]) => ({
        kind: "text_equals",
        file: FILE,
        pointer: `${FRAME}/children/[name=Text][>style=${style}]/children/[name=text]`,
        value,
      })),
    );
    expect(passing(FILE, xml(before), file.suggested)).toEqual([false, false]);
    expect(passing(FILE, xml(after), file.suggested)).toEqual([true, true]);
  });

  const contacts = (...records: string[]) =>
    `<osmo_contacts><contacts_records>${records
      .map(
        (fields) =>
          `<record><group>None</group>${fields}<birthday_date>0</birthday_date></record>`,
      )
      .join("")}</contacts_records></osmo_contacts>`;
  const HANNAH =
    "<first_name>Hannah</first_name><last_name>Okafor</last_name><email_1>hannah.okafor@example.com</email_1>";
  const DELPHINE =
    "<first_name>Delphine</first_name><last_name>Moreau</last_name><cell_phone_1>555-0163</cell_phone_1><email_1>delphine.moreau@example.com</email_1>";

  it("names a record added whole by a child's text and checks each field it entered, never a default every record holds, then counts the records", () => {
    const before = contacts(HANNAH);
    const after = contacts(HANNAH, DELPHINE);

    const file = xmlDraft(before, after, {
      role: "application_state",
      file: ".local/share/osmo/contacts.xml",
    });

    const list = "/root/children/[name=contacts_records]";
    const record = `${list}/children/[name=record][>first_name=Delphine]`;
    expect(file.suggested).toEqual([
      ...[
        ["last_name", "Moreau"],
        ["cell_phone_1", "555-0163"],
        ["email_1", "delphine.moreau@example.com"],
      ].map(([field, value]) => ({
        kind: "text_equals",
        file: ".local/share/osmo/contacts.xml",
        pointer: `${record}/children/[name=${field}]`,
        value,
      })),
      {
        kind: "member_count",
        file: ".local/share/osmo/contacts.xml",
        pointer: `${list}/children`,
        matching: "[name=record]",
        equals: 2,
      },
    ]);
    const file_ = ".local/share/osmo/contacts.xml";
    expect(passing(file_, xml(before), file.suggested)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(passing(file_, xml(after), file.suggested).every(Boolean)).toBe(
      true,
    );
  });

  it("skips an added record's identifier and stamped date, and notes a field past the text limit", () => {
    const home = ".local/share/osmo/contacts.xml";
    const essay = "N".repeat(2001);
    const book = (records: string) =>
      `<osmo_contacts><contacts_records>${records}</contacts_records></osmo_contacts>`;
    const kept =
      "<record><group>None</group><first_name>Hannah</first_name></record>";
    const before = book(kept);
    const after = book(
      `${kept}<record><id>124</id><first_name>Delphine</first_name><mdate><year>2026</year><month>11</month><day>7</day></mdate><note>${essay}</note></record>`,
    );
    const file = xmlDraft(before, after, {
      role: "application_state",
      file: home,
    });
    const values = file.suggested.flatMap((check) =>
      "value" in check && typeof check.value === "string" ? [check.value] : [],
    );
    expect(values.some((value) => value.includes("Delphine"))).toBe(true);
    expect(values).not.toContain("124");
    expect(values).not.toContain("2026");
    expect(values.some((value) => value.includes(essay))).toBe(false);
    expect(file.notes.map(({ code }) => code)).toContain("long_text");
  });
});

describe("draftTaskFiles for a named record that also holds a save time", () => {
  it("checks the edited field, not the record text that joins the timestamp", () => {
    const box = (value: string, modified: string) =>
      `<doc><box name="other"><value>Keep</value><modified>2026-11-01T10:12:00Z</modified></box><box name="target"><value>${value}</value><modified>${modified}</modified></box></doc>`;
    const before = box("Old", "2026-11-07T10:12:00Z");
    const saved = box("New", "2026-11-07T10:12:00Z");
    const restamped = box("New", "2026-11-08T09:00:00Z");
    const file = xmlDraft(before, saved);
    const values = file.suggested.flatMap((check) =>
      "value" in check && typeof check.value === "string" ? [check.value] : [],
    );
    expect(values.some((value) => value.includes("2026-11-07T10:12:00Z"))).toBe(
      false,
    );
    expect(values).toContain("New");
    expect(passing(FILE, xml(restamped), file.suggested).every(Boolean)).toBe(
      true,
    );
  });

  it("checks the paragraph, which a later save keeps, when the new text sits in a run beside a save time", () => {
    const box = (inner: string, modified: string) =>
      `<doc><box name="target"><body><p>${inner}</p></body><modified>${modified}</modified></box></doc>`;
    const before = box("<span>Old</span>", "2026-11-07T10:12:00Z");
    const saved = box("<span>New</span>", "2026-11-07T10:12:00Z");
    const unwrapped = box("New", "2026-11-08T09:00:00Z");
    const file = xmlDraft(before, saved);

    expect(
      file.suggested.flatMap((check) =>
        "pointer" in check ? [check.pointer] : [],
      ),
    ).toEqual([
      "/root/children/[name=box]/children/[name=body]/children/[name=p]",
    ]);
    expect(passing(FILE, xml(unwrapped), file.suggested).every(Boolean)).toBe(
      true,
    );
  });
});

describe("draftTaskFiles for a record removed whole", () => {
  const contacts = (...names: string[]) =>
    `<osmo_contacts><contacts_records>${names
      .map(
        (name) =>
          `<record><group>None</group><first_name>${name}</first_name><birthday_date>0</birthday_date></record>`,
      )
      .join("")}</contacts_records></osmo_contacts>`;

  it("checks the record a child names is gone, and the records' count", () => {
    const before = contacts("Hannah", "Delphine");
    const after = contacts("Hannah");

    const file = xmlDraft(before, after, {
      role: "application_state",
      file: ".local/share/osmo/contacts.xml",
    });

    const list = "/root/children/[name=contacts_records]";
    expect(file.suggested).toMatchObject([
      {
        kind: "value_absent",
        pointer: `${list}/children/[name=record][>first_name=Delphine]`,
      },
      { kind: "member_count", pointer: `${list}/children`, equals: 1 },
    ]);
    const home = ".local/share/osmo/contacts.xml";
    expect(
      [before, after, contacts("Delphine")].map((text) =>
        passing(home, xml(text), file.suggested),
      ),
    ).toEqual([
      [false, false],
      [true, true],
      [false, true],
    ]);
  });
});

describe("draftTaskFiles for records whatever their fields are called", () => {
  it("names a record of repeated <field> children by a field's text and checks its whole text, in a list at the root", () => {
    const records = (...people: [string, string][]) =>
      `<records>${people
        .map(
          ([first, last]) =>
            `<record><field>${first}</field><field>${last}</field></record>`,
        )
        .join("")}</records>`;
    const before = records(["Hannah", "Okafor"]);
    const after = records(["Hannah", "Okafor"], ["Delphine", "Moreau"]);

    const file = xmlDraft(before, after);

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer: "/root/children/[name=record][>field=Delphine]",
        value: "DelphineMoreau",
      },
      {
        kind: "member_count",
        file: FILE,
        pointer: "/root/children",
        matching: "[name=record]",
        equals: 2,
      },
    ]);
    expect(
      [before, after].map((text) => passing(FILE, xml(text), file.suggested)),
    ).toEqual([
      [false, false],
      [true, true],
    ]);
  });

  it("checks the name of a nested field despite save-time and session changes", () => {
    const records = (extra: string) =>
      `<records><record><field>Hannah</field></record>${extra}</records>`;
    const session = "123e4567-e89b-12d3-a456-426614174000";
    const added = `<record><details><name>Delphine</name><modified>2026-11-07T10:12:00Z</modified><session>${session}</session></details></record>`;
    const before = records("");
    const after = records(added);
    const restamped = records(
      added
        .replace("2026-11-07T10:12:00Z", "2026-11-08T09:00:00Z")
        .replace(session, "123e4567-e89b-12d3-a456-426614174001"),
    );
    const file = xmlDraft(before, after);
    const values = file.suggested.flatMap((check) =>
      check.kind === "text_contains" ? [check.value] : [],
    );

    expect(values).toEqual(["Delphine"]);
    expect(passing(FILE, xml(restamped), file.suggested).every(Boolean)).toBe(
      true,
    );
  });

  it.each([
    "<person><name>Delphine</name><modified>2026-11-07T10:12:00Z</modified></person><name>Moreau</name>",
    "<name>Delphine</name><person><modified>2026-11-07T10:12:00Z</modified><name>Moreau</name></person>",
  ])("keeps a nested omitted timestamp as a text boundary", (details) => {
    const records = (extra: string) =>
      `<records><record><field>Hannah</field></record>${extra}</records>`;
    const after = records(`<record><details>${details}</details></record>`);
    const checks = xmlDraft(records(""), after).suggested;
    const values = checks.flatMap((check) =>
      check.kind === "text_contains" ? [check.value] : [],
    );
    expect(values).toEqual(["Delphine", "Moreau"]);
    expect(passing(FILE, xml(after), checks).every(Boolean)).toBe(true);
  });
});

describe("draftTaskFiles for truncated and linked records", () => {
  it("suggests no check a cut view leaves undecided for a record only position names, added before the cut", () => {
    const book = (...people: string[]) =>
      `<book><contacts>${people
        .map(
          (name) =>
            `<record><field>${name}</field><field>Okafor</field></record>`,
        )
        .join(
          "",
        )}</contacts><log>${"<entry>x</entry>".repeat(2600)}</log></book>`;
    const before = book("Hannah", "Bo");
    const after = book("Hannah", "Bo", "Delphine");
    const outcomes = (text: string, checks: readonly DesktopTaskCheckInput[]) =>
      evaluateTaskChecks(
        checks.map((check, index) => ({ ...check, id: `c${String(index)}` })),
        new Map([[FILE, { format: "xml" as const, view: xml(text) }]]),
      ).map(({ passed, undecided }) => [passed, undecided === true]);

    const file = xmlDraft(before, after);

    expect(xml(after)).toMatchObject({ truncated: true });
    expect(file.notes.map(({ code }) => code)).toEqual([
      "cut_view",
      "by_position",
    ]);
    expect(outcomes(before, file.suggested)).toEqual(
      file.suggested.map(() => [false, false]),
    );
    expect(outcomes(after, file.suggested)).toEqual(
      file.suggested.map(() => [true, false]),
    );
  });

  it("checks a <link> field of a record a selector names, beside its other fields, though the record holds a save date", () => {
    const stamp = `<mdate><year>2026</year><month>11</month><day>06</day></mdate>`;
    const bookmarks = (...entries: [string, string, string][]) =>
      `<bookmarks>${entries
        .map(
          ([id, title, link]) =>
            `<bookmark id="${id}"><title>${title}</title><link>${link}</link>${stamp}</bookmark>`,
        )
        .join("")}</bookmarks>`;
    const docs: [string, string, string] = [
      "1",
      "Docs",
      "https://example.com/docs",
    ];
    const before = bookmarks(docs);
    const after = bookmarks(docs, [
      "2",
      "Release notes",
      "https://example.com/notes",
    ]);

    const file = xmlDraft(before, after);

    const bookmark = "/root/children/[name=bookmark][@id=2]";
    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer: `${bookmark}/children/[name=title]`,
        value: "Release notes",
      },
      {
        kind: "text_equals",
        file: FILE,
        pointer: `${bookmark}/children/[name=link]`,
        value: "https://example.com/notes",
      },
      {
        kind: "member_count",
        file: FILE,
        pointer: "/root/children",
        matching: "[name=bookmark]",
        equals: 2,
      },
    ]);
  });
});

describe("draftTaskFiles for an identified record's own text", () => {
  it("checks the text of repeated unnamed fields", () => {
    const records = (people: readonly (readonly [string, string, string])[]) =>
      `<doc><records>${people
        .map(
          ([id, first, last]) =>
            `<record id="${id}"><field>${first}</field><field>${last}</field></record>`,
        )
        .join("")}</records></doc>`;
    const before = records([["one", "Ada", "Lovelace"]]);
    const after = records([
      ["one", "Ada", "Lovelace"],
      ["two", "Delphine", "Moreau"],
    ]);
    const file = xmlDraft(before, after);
    const shown = file.suggested.flatMap((check) =>
      "value" in check && typeof check.value === "string" ? [check.value] : [],
    );

    expect(shown).toEqual(["Delphine", "Moreau"]);
    expect(
      file.suggested
        .filter(
          (check) =>
            "value" in check &&
            (check.value === "Delphine" || check.value === "Moreau"),
        )
        .every(
          (check) => "pointer" in check && check.pointer.includes("[@id=two]"),
        ),
    ).toBe(true);
    expect(
      file.suggested.some(
        (check) => "value" in check && check.value === "record",
      ),
    ).toBe(false);
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
    expect(passing(FILE, xml(before), file.suggested).every(Boolean)).toBe(
      false,
    );
    const stolen = records([
      ["one", "Delphine", "Moreau"],
      ["two", "Ada", "Lovelace"],
    ]);
    expect(passing(FILE, xml(stolen), file.suggested).every(Boolean)).toBe(
      false,
    );
  });

  it("checks a phone number and a clock time a person entered", () => {
    const people = (extra: string) =>
      `<doc><records><record id="one"><name>Ada</name></record>${extra}</records></doc>`;
    const before = people("");
    const after = people(
      `<record id="two"><name>Delphine</name><phone>2025550163</phone><meet>09:30:00</meet></record>`,
    );
    const file = xmlDraft(before, after);
    const shown = file.suggested.flatMap((check) =>
      "value" in check && typeof check.value === "string" ? [check.value] : [],
    );

    expect(shown).toContain("2025550163");
    expect(shown).toContain("09:30:00");
    expect(passing(FILE, xml(before), file.suggested).some(Boolean)).toBe(
      false,
    );
  });

  it("checks a field by the text the file saved, line breaks included", () => {
    const records = (people: readonly (readonly [string, string])[]) =>
      `<records>${people
        .map(
          ([id, name]) =>
            `<record id="${id}"><details>${name}</details></record>`,
        )
        .join("")}</records>`;
    const before = records([["one", "Ada"]]);
    const after = records([
      ["one", "Ada"],
      ["two", "\nMoreau\n"],
    ]);
    const file = xmlDraft(before, after);

    expect(
      file.suggested.some(
        (check) =>
          "value" in check &&
          check.value === "Moreau" &&
          "normalize_whitespace" in check &&
          check.normalize_whitespace === true,
      ),
    ).toBe(true);
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
    expect(
      passing(
        FILE,
        xml(
          records([
            ["one", "Ada"],
            ["two", "\nSomeone\n"],
          ]),
        ),
        file.suggested,
      ).some((passed) => !passed),
    ).toBe(true);
    expect(
      passing(FILE, xml(before), file.suggested).some((passed) => !passed),
    ).toBe(true);
  });
});

describe("draftTaskFiles for an added record whose words the seed already has", () => {
  const list = (people: readonly (readonly [string, string])[]) =>
    `<records>${people
      .map(
        ([first, last]) =>
          `<record><field>${first}</field><field>${last}</field></record>`,
      )
      .join("")}</records>`;

  it("checks the list text when every new field repeats a word the seed has", () => {
    const before = list([["Ada", "Lin"]]);
    const after = list([
      ["Ada", "Lin"],
      ["Lin", "Ada"],
    ]);
    const file = xmlDraft(before, after);

    expect(file.suggested.map(({ kind }) => kind)).toContain("text_equals");
    expect(passing(FILE, xml(before), file.suggested).every(Boolean)).toBe(
      false,
    );
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
  });

  it("keeps a save time out of the list check and still requires the added record", () => {
    const stamp = "2026-11-07T10:12:00Z";
    const later = "2026-11-08T09:00:00Z";
    const dated = (people: readonly (readonly [string, string, string])[]) =>
      `<records>${people
        .map(
          ([first, last, time]) =>
            `<record><field>${first}</field><field>${last}</field><modified>${time}</modified></record>`,
        )
        .join("")}</records>`;
    const before = dated([["Ada", "Lin", stamp]]);
    const after = dated([
      ["Ada", "Lin", stamp],
      ["Lin", "Ada", later],
    ]);
    const file = xmlDraft(before, after);
    const values = file.suggested.flatMap((check) =>
      "value" in check && typeof check.value === "string" ? [check.value] : [],
    );

    expect(
      values.some((value) => value.includes(stamp) || value.includes(later)),
    ).toBe(false);
    expect(values).toEqual(["LinAda"]);
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
    expect(
      passing(
        FILE,
        xml(
          dated([
            ["Ada", "Lin", stamp],
            ["Lin", "Ada", stamp],
          ]),
        ),
        file.suggested,
      ).every(Boolean),
    ).toBe(true);
    expect(
      passing(FILE, xml(before), file.suggested).some((passed) => !passed),
    ).toBe(true);
    expect(
      passing(FILE, xml(dated([["Lin", "Ada", later]])), file.suggested).some(
        (passed) => !passed,
      ),
    ).toBe(true);
    const duplicate = xmlDraft(
      before,
      dated([
        ["Ada", "Lin", stamp],
        ["Ada", "Lin", later],
      ]),
    );
    const duplicateValues = duplicate.suggested.flatMap((check) =>
      "value" in check && typeof check.value === "string" ? [check.value] : [],
    );
    expect(duplicateValues).not.toContain("AdaLin");
  });

  it("does not check a long list whole when the added record only repeats its words", () => {
    const people = Array.from(
      { length: 80 },
      () => ["NorthwindHouse", "QuillPublisher"] as const,
    );
    const before = list(people);
    const after = list([...people, ["QuillPublisher", "NorthwindHouse"]]);
    const file = xmlDraft(before, after);

    expect(file.suggested.some(({ kind }) => kind === "text_equals")).toBe(
      false,
    );
    expect(
      file.suggested.some(
        (check) =>
          "value" in check &&
          (check.value === "NorthwindHouse" ||
            check.value === "QuillPublisher"),
      ),
    ).toBe(false);
  });
});

describe("draftTaskFiles for a formatted list", () => {
  const list = (items: string) => `<shopping><list>${items}</list></shopping>`;
  const plain = "<list-item>milk</list-item>";
  const item = (text: string) => `<list-item><bold>${text}</bold></list-item>`;

  it("checks a new formatted item by the list's whole text, so a different item fails", () => {
    const before = list(plain);
    const after = list(`${plain}${item("olive oil")}`);
    const file = xmlDraft(before, after);

    expect(
      file.suggested.some(
        (check) =>
          check.kind === "text_contains" &&
          "value" in check &&
          check.value === "olive oil",
      ),
    ).toBe(false);
    expect(file.suggested.some(({ kind }) => kind === "text_equals")).toBe(
      true,
    );
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
    expect(
      passing(
        FILE,
        xml(list(`${plain}${item("no olive oil")}`)),
        file.suggested,
      ),
    ).toContain(false);
  });
});

describe("draftTaskFiles for a paragraph made of runs", () => {
  const body = (added: string) =>
    `<office:document-content xmlns:office="urn:office" xmlns:text="urn:text" xmlns:xlink="urn:xlink"><office:body><office:text><text:p>Plan for Monday</text:p>${added}</office:text></office:body></office:document-content>`;
  const meeting = (day: string) =>
    `<text:p><text:span>Meet </text:span><text:a xlink:href="#${day}">${day}</text:a></text:p>`;

  it("checks a new paragraph of runs of different tags by its text, as text rather than a record of fields", () => {
    const before = body("");
    const after = body(meeting("Monday"));

    const file = xmlDraft(before, after);

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer:
          "/root/children/[name=office:body]/children/[name=office:text]",
        value: "Plan for MondayMeet Monday",
      },
    ]);
    expect(
      passing(FILE, xml(body(meeting("Tuesday"))), file.suggested),
    ).toContain(false);
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
  });

  it("checks a Word paragraph's whole text where an edit appends a run of elements beside a kept run, not the run as a record", () => {
    const paragraph = (runs: string) =>
      `<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>Meeting at </w:t></w:r>${runs}</w:p></w:body></w:document>`;
    const bold = (text: string) =>
      `<w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r>`;

    const file = xmlDraft(paragraph(""), paragraph(bold("3:30")));

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer: "/root/children/[name=w:body]/children/[name=w:p]",
        value: "Meeting at 3:30",
      },
    ]);
    expect(
      [bold("3:30"), bold("13:30")].map((runs) =>
        passing(FILE, xml(paragraph(runs)), file.suggested),
      ),
    ).toEqual([[true], [false]]);
  });

  it("checks a list's whole text where an edit appends an item that only formats its text, which a wrong item fails", () => {
    const list = (items: string) =>
      `<note><text><note-content><list><list-item>bread</list-item><list-item>eggs</list-item>${items}</list></note-content></text></note>`;
    const item = (text: string) =>
      `<list-item><bold>${text}</bold></list-item>`;

    const file = xmlDraft(list(""), list(item("olive oil")));

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer:
          "/root/children/[name=text]/children/[name=note-content]/children/[name=list]",
        value: "breadeggsolive oil",
      },
    ]);
    expect(
      [item("olive oil"), item("no olive oil")].map((items) =>
        passing(FILE, xml(list(items)), file.suggested),
      ),
    ).toEqual([[true], [false]]);
  });
});

describe("draftTaskFiles for an element added to a list", () => {
  const ledger = (operations: string) =>
    `<homebank><settings theme="light"/>${operations}</homebank>`;
  const RENT =
    '<ope date="739900" amount="-1450.00" account="1" category="12" flags="0" wording="October rent"/>';

  it("checks each attribute of the new member, best ranked first, leaving out its selector, identifiers, times and volatile values", () => {
    const groceries =
      '<ope name="groceries" id="1325" date="739924" amount="-64.18" account="1" category="44" flags="0" created="2026-11-04T10:00:00Z" uuid="0b5c1f0e-3c1d-4f7a-9a3e-2d7f5b8c9e10" wording="Weekly groceries"/>';

    const file = xmlDraft(ledger(RENT), ledger(RENT + groceries));

    const check = (
      key: string,
      value: string | number,
      tolerance?: number,
    ) => ({
      kind: "value_equals",
      file: FILE,
      pointer: `/root/children/[name=ope][@name=groceries]/attributes/${key}`,
      value,
      ...(tolerance === undefined ? {} : { tolerance }),
    });
    expect(file.suggested).toEqual([
      check("wording", "Weekly groceries"),
      check("account", "1"),
      check("category", "44"),
      check("flags", "0"),
      check("date", "739924"),
      check("amount", -64.18, 0.001),
      {
        kind: "member_count",
        file: FILE,
        pointer: "/root/children",
        matching: "[name=ope]",
        equals: 2,
      },
    ]);
  });

  it("checks at most six attributes, and an element with no like sibling by its presence", () => {
    const wide = `<ope ${["a", "b", "c", "d", "e", "f", "g", "h"]
      .map((key) => `${key}="value ${key}"`)
      .join(" ")} wording="Weekly groceries"/>`;
    const added = xmlDraft(ledger(RENT), ledger(RENT + wide));
    expect(
      added.suggested.filter(({ kind }) => kind === "value_equals"),
    ).toHaveLength(6);

    const alone = xmlDraft(ledger(""), ledger('<budget year="2026"/>'));
    expect(alone.suggested).toEqual([
      {
        kind: "value_equals",
        file: FILE,
        pointer: "/root/children/[name=budget]/name",
        value: "budget",
      },
    ]);
  });
});

describe("draftTaskFiles for a transaction appended to a Grisbi file", () => {
  const accounts = (
    ...rows: (readonly [string, string, string, string, string])[]
  ) =>
    `<Grisbi>${rows
      .map(
        ([nb, date, amount, party, category]) =>
          `<Transaction Ac="1" Nb="${nb}" Id="(null)" Dt="${date}" Cu="1" Am="${amount}" Exb="0" Pa="${party}" Ca="${category}" Sca="8" No="(null)" Ma="0" />`,
      )
      .join("")}<Party Nb="4" Na="Clearwater Utilities" /></Grisbi>`;
  const KEPT = [
    ["1", "10/02/2026", "-1150.00", "1", "18"],
    ["2", "10/05/2026", "-86.40", "2", "6"],
    ["3", "09/21/2026", "-41.30", "4", "18"],
  ] as const;

  it("names the new transaction by its number, not the placeholder id every one holds, and checks what was entered before the defaults", () => {
    const before = accounts(...KEPT);
    const after = accounts(...KEPT, ["4", "10/21/2026", "-58.75", "4", "18"]);

    const file = xmlDraft(before, after);

    const at = (key: string) =>
      `/root/children/[name=Transaction][@Nb=4]/attributes/${key}`;
    expect(file.suggested.slice(0, 4)).toEqual([
      { kind: "value_equals", file: FILE, pointer: at("Pa"), value: "4" },
      { kind: "value_equals", file: FILE, pointer: at("Ca"), value: "18" },
      {
        kind: "value_equals",
        file: FILE,
        pointer: at("Dt"),
        value: "10/21/2026",
      },
      {
        kind: "value_equals",
        file: FILE,
        pointer: at("Am"),
        value: -58.75,
        tolerance: 0.001,
      },
    ]);
    expect(file.suggested.at(-1)).toMatchObject({
      kind: "member_count",
      equals: 4,
    });
    expect(file.notes).toEqual([]);
    expect(passing(FILE, xml(before), file.suggested)).not.toContain(true);
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
  });
});

describe("draftTaskFiles for decimals near a seed the evaluator reads as a number", () => {
  it.each([
    ["element text", (value: string) => `<doc><total>${value}</total></doc>`],
    ["attribute", (value: string) => `<doc><total amount="${value}"/></doc>`],
  ])(
    "retains an exact check when %s has a whitespace-padded seed within tolerance",
    (_kind, document) => {
      const before = document(" 10 ");
      const after = document("10.0005");
      const draft = xmlDraft(before, after);
      expect(draft.suggested).not.toEqual([]);
      expect(draft.suggested.some((check) => "tolerance" in check)).toBe(false);
      expect(passing(FILE, xml(before), draft.suggested)).not.toContain(true);
      expect(passing(FILE, xml(after), draft.suggested).every(Boolean)).toBe(
        true,
      );
    },
  );

  it("suggests no check by number that the seed's value, as `10` or `1e1`, already passes", () => {
    for (const seed of ["10", "1e1"]) {
      const value = (text: string) =>
        `<doc><total>${text}</total><note>x</note></doc>`;

      const file = xmlDraft(value(seed), value("10.0005"));

      expect(file.suggested).not.toEqual([]);
      expect(passing(FILE, xml(value(seed)), file.suggested)).not.toContain(
        true,
      );
      expect(
        passing(FILE, xml(value("10.0005")), file.suggested).every(Boolean),
      ).toBe(true);
    }
  });
});

describe("draftTaskFiles for decimals", () => {
  it.each([
    ["100000000000000.01", "100000000000000.02"],
    ["123456789012345678.0", "123456789012345679.0"],
    ["-8796093022208.001", "-8796093022208.0021"],
  ])(
    "distinguishes %s from %s in both element text and attributes",
    (expected, other) => {
      const total = (value: string) =>
        `<doc><total amount="${value}">${value}</total></doc>`;
      const { suggested } = xmlDraft(total("0"), total(expected));
      const passes = (value: string) =>
        passing(FILE, xml(total(value)), suggested);
      expect(passes(expected)).toEqual([true, true]);
      expect(passes(other)).toEqual([false, false]);
    },
  );

  it("checks a decimal the app writes as text by its number within 0.001, unless the seed's is that close too", () => {
    const shape = (x: string, y: string, size: string) =>
      `<doc><shape name="logo" x="${x}" y="${y}" size="${size}"/></doc>`;

    const file = xmlDraft(
      shape("146.83", "10.5", "12"),
      shape("150.25", "10.5000001", "14"),
    );

    const logo = "/root/children/[name=shape]";
    expect(file.suggested).toEqual([
      {
        kind: "value_equals",
        file: FILE,
        pointer: `${logo}/attributes/x`,
        value: 150.25,
        tolerance: 0.001,
      },
      {
        kind: "value_equals",
        file: FILE,
        pointer: `${logo}/attributes/y`,
        value: "10.5000001",
      },
      {
        kind: "value_equals",
        file: FILE,
        pointer: `${logo}/attributes/size`,
        value: "14",
      },
    ]);
  });

  it("checks a decimal by the element's whole text, so a save that splits the same digits across a run passes", () => {
    const cell = (inner: string) =>
      `<Cells><Cell Row="2" Col="3">${inner}</Cell><Cell Row="2" Col="4">1</Cell></Cells>`;
    const before = cell("405.1");
    const after = cell("437.8");
    const file = xmlDraft(before, after);

    const passes = (inner: string) =>
      passing(FILE, xml(cell(inner)), file.suggested);
    expect(file.suggested).toMatchObject([
      { kind: "value_equals", value: 437.8, tolerance: 0.001 },
    ]);
    for (const same of [
      "437.8",
      "437.80",
      "437.80000000000001",
      "437.<span>8</span>",
    ])
      expect(passes(same)).toEqual([true]);
    expect(passes("\n437.80000000000001\n")).toEqual([true]);
    expect(passes("437.89")).toEqual([false]);
    const padded = xmlDraft(cell("1"), cell("\n437.80000000000001\n"));
    expect(padded.suggested).toMatchObject([
      { kind: "value_equals", value: 437.8, tolerance: 0.001 },
    ]);
    expect(passing(FILE, xml(cell("437.8")), padded.suggested)).toEqual([true]);
    expect(passes("four hundred")).toEqual([false]);
  });

  it("checks a decimal so it fails at a seed whose integer is within the tolerance of it", () => {
    const sheet = (rate: string) =>
      `<Cells><Cell Row="2" Col="3">${rate}</Cell><Cell Row="3" Col="3">5</Cell></Cells>`;
    const before = sheet("0");
    const after = sheet("0.0005");

    const file = xmlDraft(before, after);

    expect(file.suggested).toHaveLength(1);
    expect(
      [before, after].map((text) => passing(FILE, xml(text), file.suggested)),
    ).toEqual([[false], [true]]);
  });

  it("does not give a line-broken decimal a tolerance the trimmed seed already meets", () => {
    const sheet = (rate: string) =>
      `<Cells><Cell Row="2" Col="3">${rate}</Cell><Cell Row="3" Col="3">5</Cell></Cells>`;
    const before = sheet("\n10\n");
    const after = sheet("\n10.0005\n");
    const file = xmlDraft(before, after);

    expect(file.suggested.some((check) => "tolerance" in check)).toBe(false);
    expect(passing(FILE, xml(before), file.suggested)).toContain(false);
    expect(passing(FILE, xml(after), file.suggested).every(Boolean)).toBe(true);
  });
});

describe("draftTaskFiles for records in a list, as Tellico keeps books", () => {
  const books = (...entries: string[]) =>
    `<tellico><collection title="My Books"><fields><field name="title" title="Title"/></fields>${entries.join("")}</collection></tellico>`;
  const stamp = (tag: string, day: string) =>
    `<${tag} calendar="gregorian"><year>2026</year><month>11</month><day>${day}</day></${tag}>`;
  const book = (
    id: string,
    [title, author, publisher, year]: readonly string[],
    [made, changed]: readonly [string, string] = ["06", "06"],
  ) =>
    `<entry id="${id}"><title>${title ?? ""}</title><authors><author>${author ?? ""}</author></authors><publisher>${publisher ?? ""}</publisher><pub_year>${year ?? ""}</pub_year><id>${id}</id>${stamp("cdate", made)}${stamp("mdate", changed)}</entry>`;
  const LANTERN = ["The Lantern Keeper", "Mira Okonkwo", "Quill Books", "2019"];
  const SALT = ["Salt Roads", "Tomas Lindqvist", "Northwind House", "2015"];
  const ORCHARD = [
    "The Glass Orchard",
    "Aurelio Benn",
    "Northwind House",
    "2022",
  ];
  const entry = (id: string) =>
    `/root/children/[name=collection]/children/[name=entry][@id=${id}]`;

  it("checks each field of a record appended to the list by the id it was given, never the list's whole text or the dates the app stamps", () => {
    const before = books(book("1", LANTERN), book("2", SALT));
    const after = books(
      book("1", LANTERN),
      book("2", SALT),
      book("3", ORCHARD),
    );

    const file = xmlDraft(before, after);

    expect(file.values.map(({ pointer, note }) => [pointer, note])).toEqual([
      ...["title", "authors", "publisher", "pub_year", "id"].map((field) => [
        `${entry("3")}/children/[name=${field}]`,
        undefined,
      ]),
      [`${entry("3")}/children/[name=cdate]`, "timestamp"],
      [`${entry("3")}/children/[name=mdate]`, "timestamp"],
    ]);
    expect(file.suggested).toEqual([
      ...["title", "authors", "publisher", "pub_year"].map((field, index) => ({
        kind: "text_equals",
        file: FILE,
        pointer: `${entry("3")}/children/[name=${field}]`,
        value: ORCHARD[index],
      })),
      {
        kind: "member_count",
        file: FILE,
        pointer: "/root/children/[name=collection]/children",
        matching: "[name=entry]",
        equals: 3,
      },
    ]);
    const later = books(
      book("1", LANTERN),
      book("2", SALT),
      book("3", ORCHARD, ["09", "09"]),
    );
    expect(
      [before, after, later].map((text) =>
        passing(FILE, xml(text), file.suggested),
      ),
    ).toEqual([
      [false, false, false, false, false],
      [true, true, true, true, true],
      [true, true, true, true, true],
    ]);
  });

  it("checks a date a user enters in parts, as a birthday, as any other edit, since no tag names it bookkeeping", () => {
    const people = (day: string) =>
      `<people><person id="1"><name>Ada</name><birthday><year>1990</year><month>05</month><day>${day}</day></birthday></person><person id="2"><name>Bo</name><birthday><year>1985</year><month>01</month><day>02</day></birthday></person></people>`;
    const before = people("12");
    const after = people("14");

    const file = xmlDraft(before, after);

    expect(file.values).toEqual([
      {
        pointer:
          "/root/children/[name=person][@id=1]/children/[name=birthday]/children/[name=day]/children/0",
        kind: "changed",
        before: "12",
        after: "14",
      },
    ]);
    expect(file.suggested).not.toEqual([]);
    expect(
      [before, after].map((text) => passing(FILE, xml(text), file.suggested)),
    ).toEqual([
      file.suggested.map(() => false),
      file.suggested.map(() => true),
    ]);
    expect(file.notes).toEqual([]);
  });

  it("notes a date stamped in parts as a timestamp, never a check, and checks an edit beside it by the field it changed", () => {
    const before = books(book("1", LANTERN), book("2", SALT));
    const renamed = ["Salt Road", ...SALT.slice(1)];

    const edited = xmlDraft(
      before,
      books(book("1", LANTERN), book("2", renamed, ["06", "07"])),
    );
    const restamped = xmlDraft(
      before,
      books(book("1", LANTERN), book("2", SALT, ["06", "07"])),
    );

    expect(edited.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer: `${entry("2")}/children/[name=title]`,
        value: "Salt Road",
      },
    ]);
    expect(
      edited.values.map(({ pointer, note }) => [pointer, note ?? null]),
    ).toEqual([
      [`${entry("2")}/children/[name=title]/children/0`, null],
      [
        `${entry("2")}/children/[name=mdate]/children/[name=day]/children/0`,
        "timestamp",
      ],
    ]);
    expect(restamped.suggested).toEqual([]);
    expect(restamped.notes.map(({ code }) => code)).toEqual([
      "view_state_only",
    ]);
  });
});

it("reads a sibling list once for many elements added to it", () => {
  const rows = (prefix: string, count: number) =>
    Array.from(
      { length: count },
      (_, index) =>
        `<row id="${prefix}-${String(index)}" name="${prefix} ${String(index)}"><title>${prefix} ${String(index)}</title></row>`,
    ).join("");
  const before = `<doc>${rows("seed", 512)}</doc>`;
  const after = `<doc>${rows("seed", 512)}${rows("new", 32)}</doc>`;
  const final = xml(after) as { root: { children: JsonValue[] } };
  let reads = 0;
  final.root.children = new Proxy(final.root.children, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) reads += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const [draft] = draftOf({
    [FILE]: statePath("document", "xml", xml(before), final),
  });
  expect(draft?.suggested.length).toBeGreaterThan(0);
  expect(reads).toBeLessThanOrEqual(4.5 * (512 + 32) * 32);
});

it("reuses same-tag siblings when copied attributes are checked on added elements", () => {
  const row = (id: string, text: string) =>
    `<item id="${id}" type="note" kind="text"><title>${text}</title></item>`;
  const noise = Array.from(
    { length: 1000 },
    (_, index) => `<noise a="1" b="2">Noise ${String(index)}</noise>`,
  ).join("");
  const seeds = Array.from({ length: 4 }, (_, index) =>
    row(`seed-id-${String(index)}`, `Old ${String(index)}`),
  ).join("");
  const final = xml(
    `<doc>${noise}${seeds}${Array.from({ length: 32 }, (_, index) =>
      row(`new-id-${String(index)}`, `New ${String(index)}`),
    ).join("")}</doc>`,
  ) as { root: { children: JsonValue[] } };
  const baseline = xml(`<doc>${noise}${seeds}</doc>`) as typeof final;
  let reads = 0;
  for (const view of [baseline, final])
    view.root.children = new Proxy(view.root.children, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) reads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
  const context: AddedContext = {
    file: FILE,
    ends: { baseline, final },
    named: () => true,
    chars: 2000,
    referenceRoots: () => [],
  };
  const suggested = withPointerCache(() =>
    withSiblingCache(() =>
      Array.from({ length: 10 }, (_, index) => {
        const at = baseline.root.children.length + index;
        return attributeChecks(
          context,
          `/root/children/${String(at)}`,
          final.root.children[at] as Parameters<typeof attributeChecks>[2],
        );
      }),
    ),
  );
  expect(suggested.every((checks) => checks.length === 0)).toBe(true);
  expect(reads).toBeLessThanOrEqual(3 * final.root.children.length);
});
