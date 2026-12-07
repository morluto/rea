import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import type { TaskFileView } from "./appTaskChecks.js";

/** Views of every format data/get serves, including the ones a check cannot read. */
export const CHECK_VIEWS: Readonly<Record<string, TaskFileView>> = {
  "Documents/todo.txt": {
    format: "text",
    view: {
      lines: ["buy bread", "buy milk", "buy milk", "CIRCLE", "naïve café"],
      line_count: 5,
      truncated: false,
    },
  },
  "Documents/long.txt": {
    format: "text",
    view: { lines: ["a"], line_count: 6000, truncated: true },
  },
  ".config/notes/settings.json": {
    format: "json",
    view: {
      wrap: true,
      size: 12,
      ratio: 0.5,
      zero: 0,
      tags: ["a", "b"],
      "a/b": { "~k": null },
      scale: "1.2500",
      shaped: { name: "Cell", attributes: {}, children: ["437.8"] },
    },
  },
  ".config/notes/app.ini": {
    format: "keyfile",
    view: { groups: { ui: { wrap: "false" } } },
  },
  ".config/notes/layout.xml": {
    format: "xml",
    view: {
      root: { name: "layout", attributes: { width: "80" }, children: [] },
      truncated: true,
    },
  },
  ".local/share/notes/notes.db": {
    format: "sqlite",
    view: {
      tables: {
        notes: {
          columns: ["id", "body", "done"],
          primary_key: ["id"],
          rows: [
            [1, "a", 0],
            [2, "b", 1],
          ],
          truncated: false,
        },
        big: { columns: ["id"], primary_key: [], rows: [[1]], truncated: true },
        broken: { error: "malformed" },
      },
      tables_truncated: false,
    },
  },
  ".local/share/notes/cut.db": {
    format: "sqlite",
    view: { tables: {}, tables_truncated: true },
  },
  "Documents/plate.FCStd": {
    format: "zip",
    view: {
      entries: [
        {
          name: "Document.xml",
          size: 300,
          sha256: "a".repeat(64),
          format: "xml",
          view: {
            root: {
              name: "Document",
              attributes: {},
              children: [
                element("Object", { name: "Plate", type: "Part::Box" }),
                element("Object", { name: "Hole", type: "Part::Cylinder" }, [
                  element("Property", { name: "Radius" }, [
                    element("Float", { value: "5.0000000000000000" }),
                  ]),
                ]),
                element("Object", { name: "Pad", type: "Part::Box" }),
                "saved by hand",
              ],
            },
            truncated: false,
          },
          view_error: null,
        },
        {
          name: "thumbnails/Thumbnail.png",
          size: 3,
          sha256: "b".repeat(64),
          format: "binary",
          view: null,
          view_error: null,
        },
        {
          name: "shape.brp",
          size: 9000,
          sha256: "c".repeat(64),
          format: "text",
          view: { lines: ["a"], line_count: 6000, truncated: true },
          view_error: null,
        },
        {
          name: "huge.brp",
          size: 17_000_000,
          sha256: null,
          format: null,
          view: null,
          view_error: "larger than the 16 MiB an entry's view reads",
        },
        {
          name: "empty.json",
          size: 4,
          sha256: "f".repeat(64),
          format: "json",
          view: null,
          view_error: null,
        },
      ],
      entry_count: 5,
      truncated: false,
    },
  },
  "Documents/many.zip": {
    format: "zip",
    view: { entries: [], entry_count: 1200, truncated: true },
  },
  "Documents/shaped.zip": {
    format: "zip",
    view: {
      entries: [
        {
          name: "a.json",
          format: "json",
          view: {
            nodes: [
              {
                name: "node",
                attributes: {},
                children: [],
                data: { Title: "New" },
              },
            ],
          },
        },
      ],
      entry_count: 1,
      truncated: false,
    },
  },
  "Documents/cut.xml": {
    format: "xml",
    view: {
      root: element("doc", {}, [element("p", { id: "1" }), "kept"]),
      truncated: true,
    },
  },
  "Documents/listing.zip": {
    format: "zip",
    view: {
      entries: [
        {
          name: "a.json",
          size: 7,
          sha256: "d".repeat(64),
          format: "json",
          view: { x: 1 },
          view_error: null,
        },
        {
          name: "page.xml",
          size: 9000,
          sha256: "e".repeat(64),
          format: "xml",
          view: {
            root: element("page", {}, [element("p", { id: "1" })]),
            truncated: true,
          },
          view_error: null,
        },
      ],
      entry_count: 1500,
      truncated: true,
    },
  },
  "Documents/meeting.xml": {
    format: "xml",
    view: {
      doctype: { name: "doc", public_id: null, system_id: "meeting.dtd" },
      root: element("doc", { lang: "en" }, [
        element("p", { id: "time" }, [
          "Starts at ",
          element("c", {}, ["3"]),
          ":",
          element("c", {}, ["30"]),
          " today.",
        ]),
        element("p", { id: "spaced" }, [
          "\n  Doors\topen ",
          element("b", {}, ["  early "]),
          "\n",
        ]),
        element("p", { id: "empty" }),
        element("p", { id: "deep" }, [
          element("q", {}, [element("r", {}, ["x"]), "y"]),
          "z",
        ]),
      ]),
      truncated: false,
    },
  },
  "Documents/cut-number.xml": {
    format: "xml",
    view: {
      root: element("Cell", {}, ["437.", "8"]),
      truncated: true,
    },
  },
  "Documents/budget.xml": {
    format: "xml",
    view: {
      root: element("Cells", {}, [
        element("Cell", { Row: "2", Col: "3" }, ["437.80000000000001"]),
        element("Cell", { Row: "2", Col: "2" }, ["398.2"]),
        element("Cell", { Row: "3", Col: "3" }, ["174.9"]),
        element("Cell", { Row: "5", Col: "3" }, [
          "437.",
          element("span", {}, ["80"]),
        ]),
        element("Cell", { Row: "6", Col: "3" }, ["four hundred"]),
      ]),
      truncated: false,
    },
  },
  "Documents/people.xml": {
    format: "xml",
    view: {
      root: element("people", {}, [
        element("person", {}, [
          element("details", {}, [
            "Delphine",
            element("modified", {}, ["Thu Nov  5 09:20:31 2026"]),
          ]),
          element("date", {}, ["2026-11-07T10:12:00Z"]),
        ]),
        element("person", {}, [
          element("details", {}, ["Ada"]),
          element("date", {}, ["2026-11-08T09:00:00Z"]),
        ]),
        element("person", {}, [
          element("details", {}, [
            "Alpha",
            element("saved", {}, ["٢٠٢٦-١١-٠٧T١٠:١٢:٠٠Z"]),
          ]),
        ]),
      ]),
      truncated: false,
    },
  },
  "Documents/placed-notes.xml": {
    format: "xml",
    view: {
      root: element("layer", {}, [
        element("text", { x: "1", y: "2" }, ["Buy eggs"]),
        element("text", { x: "3", y: "4" }, ["Do not Buy eggs"]),
      ]),
      truncated: false,
    },
  },
  "Documents/flyer.sla": {
    format: "xml",
    view: {
      root: element("SCRIBUSUTF8NEW", { Version: "1.6.1" }, [
        element("DOCUMENT", {}, [
          element("PAGEOBJECT", { ANNAME: "Headline" }, [
            element("StoryText", {}, [
              element("DefaultStyle", {}),
              element("ITEXT", { CH: "Spring " }),
              element("ITEXT", { FONT: "Sans Bold", CH: "Fair" }),
              "typed",
            ]),
          ]),
          element("PAGEOBJECT", { ANNAME: "Body" }, [
            element("StoryText", {}, [
              element("ITEXT", { CH: "Doors \n open" }),
              element("ITEXT", { CH: "  at noon" }),
            ]),
          ]),
        ]),
      ]),
      truncated: false,
    },
  },
  ".local/share/osmo/contacts_records.xml": {
    format: "xml",
    view: {
      root: element("osmo_contacts", {}, [
        contact("Delphine", "Moreau"),
        contact("\n  Bastien\t", "Roy"),
        contact("Delphine", "Abara"),
        element("group", {}, [element("first_name", {}, ["Delphine"])]),
      ]),
      truncated: false,
    },
  },
  "Documents/reading-list.trln": {
    format: "json",
    view: {
      nodes: [
        {
          children: [],
          data: { Title: "The Guns of August", Year: "1962" },
          format: "BOOK",
          uid: "812403bed9f511f19fc4edd4f1920549",
        },
        {
          name: "node",
          attributes: {},
          children: [],
          data: {
            Author: "Peter Frankopan",
            Pages: 636,
            Title: "The Silk Roads",
            Year: "2015",
          },
          format: "BOOK",
          uid: "fc11808dd9f511f181b7edd4f1920549",
        },
        {
          children: ["812403bed9f511f19fc4edd4f1920549"],
          data: { NAME: "History" },
          format: "CATEGORY",
          uid: "7584d494d9f511f1a873edd4f1920549",
        },
        {
          children: [],
          data: { Title: { text: "Margins" } },
          format: "NOTE",
          meta: { "@type": "Note", "a~1b": "tilde", "x/y": "slash" },
          uid: "0a11808dd9f511f181b7edd4f1920549",
        },
      ],
    },
  },
  "Documents/feedback.glade": {
    format: "xml",
    view: {
      root: element("interface", {}, [
        element("child", {}, [
          element("object", { class: "GtkButton", id: "cancel_button" }, [
            element("property", { name: "label" }, ["Cancel"]),
          ]),
          element("packing", {}, [
            element("property", { name: "position" }, ["0"]),
          ]),
        ]),
        element("child", {}, [
          element("object", { class: "GtkButton", id: "submit_button" }, [
            element("property", { name: "label", translatable: "yes" }, [
              "\n  Send\tFeedback ",
            ]),
          ]),
          element("packing", {}, [
            element("property", { name: "position" }, ["1"]),
          ]),
        ]),
        element("child", {}, [
          element("object", { class: "GtkBox" }, [
            element("child", {}, [
              element("object", { class: "GtkLabel", id: "intro_label" }, [
                element("property", { name: "label" }, ["Tell us"]),
              ]),
            ]),
          ]),
        ]),
      ]),
      truncated: false,
    },
  },
  "Documents/ledger.json": {
    format: "json",
    view: [
      { payee: "Grocer", amount: 12 },
      { payee: "Rent", amount: 900 },
      { payee: "Grocer", amount: 30 },
    ],
  },
  "Documents/photo.png": { format: "binary", view: null },
  "Documents/huge.txt": {
    format: null,
    view: null,
    error: "larger than 64 MiB, the most the view reads",
  },
  "Documents/Budget.gnumeric": {
    format: "xml",
    compression: "gzip",
    view: {
      root: element("gnm:Workbook", {}, [
        element("gnm:Name", {}, ["Budget"]),
        element("gnm:Cell", { Row: "1", Col: "2" }, ["437.80000000000001"]),
      ]),
      truncated: false,
    },
  },
  "Documents/bomb.gnumeric": {
    format: null,
    compression: "gzip",
    view: null,
    error: "expands more than 100 times, so it is not read",
  },
  "Documents/damaged.gnumeric": {
    format: null,
    compression: "gzip",
    view: null,
    error: "not a readable gzip stream",
  },
};

/** An Osmo contact: fields as child elements, no attributes. */
function contact(first: string, last: string): JsonValue {
  return element("contact", {}, [
    element("first_name", {}, [first]),
    element("last_name", {}, [last]),
  ]);
}

/** An element of REA's XML view. */
function element(
  name: string,
  attributes: Record<string, string>,
  children: JsonValue[] = [],
): JsonValue {
  return { name, attributes, children };
}

export const valueCheck = <
  Kind extends "value_equals" | "text_equals" | "text_contains",
  Value extends JsonValue,
>(
  kind: Kind,
  file: string,
  pointer: string,
  value: Value,
) => ({ kind, file, pointer, value });

const todo = "Documents/todo.txt";
const settings = ".config/notes/settings.json";
const db = ".local/share/notes/notes.db";
const absent = "Documents/absent.txt";
const plate = "Documents/plate.FCStd";
const objects = "/entries/[name=Document.xml]/view/root/children";
const radius = `${objects}/[name=Object][@name=Hole]/children/[name=Property][@name=Radius]/children/[name=Float]/attributes/value`;

/** Selectors over arrays a view may hold only part of stay undecided; positions stay decided on what it holds. */
const PARTIAL_SELECTOR_CASES: readonly (readonly [
  DesktopTaskCheckInput,
  boolean,
])[] = [
  [
    valueCheck(
      "value_equals",
      "Documents/cut.xml",
      "/root/children/[name=p]/attributes/id",
      "1",
    ),
    false,
  ],
  [
    valueCheck(
      "value_equals",
      "Documents/cut.xml",
      "/root/children/0/attributes/id",
      "1",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      "Documents/listing.zip",
      "/entries/[name=a.json]/view/x",
      1,
    ),
    false,
  ],
  [
    valueCheck("value_equals", "Documents/listing.zip", "/entries/0/view/x", 1),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      "Documents/listing.zip",
      "/entries/1/view/root/children/[name=p]/attributes/id",
      "1",
    ),
    false,
  ],
];

/** Selectors: one member matched, none, several, or a malformed one, through a zip view. */
const SELECTOR_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] = [
  [
    valueCheck(
      "value_equals",
      plate,
      `${objects}/[name=Object][@name=Hole]/attributes/type`,
      "Part::Cylinder",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      plate,
      `${objects}/[name=Object][@type=Part::Box]/attributes/name`,
      "Plate",
    ),
    false,
  ],
  [
    valueCheck(
      "value_equals",
      plate,
      `${objects}/[name=Object][@name=Gone]/attributes/name`,
      "Gone",
    ),
    false,
  ],
  [
    valueCheck(
      "value_equals",
      plate,
      `${objects}/[name=Object][@name=Gone]`,
      "Gone",
    ),
    false,
  ],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: `${objects}/[name=Object][@name=Gone]`,
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: `${objects}/[name=Object][@name=Gone]/attributes/type`,
    },
    false,
  ],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: `${objects}/[name=Object][@type=Part::Box]`,
    },
    false,
  ],
  [valueCheck("value_equals", settings, "/tags/[x]", "a"), false],
  [{ kind: "value_absent", file: settings, pointer: "/tags/[name=a]" }, true],
  [
    valueCheck(
      "value_equals",
      plate,
      "/entries/[name=thumbnails~1Thumbnail.png]/format",
      "binary",
    ),
    true,
  ],
  [valueCheck("value_equals", plate, "/entries/0/name", "Document.xml"), true],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: "/entries/[name=Document.xml]/view/root/attributes/x",
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: "/entries/[name=shape.brp]/view/lines/5",
    },
    false,
  ],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: "/entries/[name=huge.brp]/view/lines/0",
    },
    false,
  ],
  [
    { kind: "value_absent", file: plate, pointer: "/entries/[name=gone.txt]" },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: "Documents/many.zip",
      pointer: "/entries/[name=gone.txt]",
    },
    false,
  ],
  [{ kind: "lines_present", file: plate, lines: ["a"] }, false],
  [
    valueCheck("value_equals", plate, "/entries/[name=huge.brp]/view", null),
    false,
  ],
  [
    valueCheck("value_equals", plate, "/entries/[name=empty.json]/view", null),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      plate,
      "/entries/[name=thumbnails~1Thumbnail.png]/view",
      null,
    ),
    false,
  ],
  [
    {
      kind: "value_absent",
      file: plate,
      pointer: "/entries/[name=thumbnails~1Thumbnail.png]/view/x",
    },
    false,
  ],
  [
    valueCheck(
      "value_equals",
      plate,
      "/entries/[name=thumbnails~1Thumbnail.png]/size",
      3,
    ),
    true,
  ],
  ...PARTIAL_SELECTOR_CASES,
];

/** Numbers within a tolerance, numeral strings read as numbers, anything else refused. */
const TOLERANCE_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] =
  [
    [
      {
        kind: "value_equals",
        file: plate,
        pointer: radius,
        value: 5,
        tolerance: 0.01,
      },
      true,
    ],
    [
      {
        kind: "value_equals",
        file: plate,
        pointer: radius,
        value: 5.1,
        tolerance: 0.01,
      },
      false,
    ],
    [
      {
        kind: "value_equals",
        file: plate,
        pointer: `${objects}/[name=Object][@name=Hole]/attributes/type`,
        value: 5,
        tolerance: 1,
      },
      false,
    ],
    [
      {
        kind: "value_equals",
        file: settings,
        pointer: "/ratio",
        value: 0.49,
        tolerance: 0.02,
      },
      true,
    ],
    [
      {
        kind: "value_equals",
        file: settings,
        pointer: "/wrap",
        value: 1,
        tolerance: 0,
      },
      false,
    ],
    [
      {
        kind: "value_equals",
        file: settings,
        pointer: "/scale",
        value: 1.25,
        tolerance: 0,
      },
      true,
    ],
    [
      {
        kind: "value_equals",
        file: settings,
        pointer: "/missing",
        value: 1,
        tolerance: 0,
      },
      false,
    ],
    // A cell's text by two attributes together, in either order, as drafts name cells.
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Col=3][@Row=2]/children/0",
        value: 437.8,
        tolerance: 0.001,
      },
      true,
    ],
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Row=2][@Col=3]/children/0",
        value: 437.9,
        tolerance: 0.001,
      },
      false,
    ],
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Col=3]/children/0",
        value: 437.8,
        tolerance: 0.001,
      },
      false,
    ],
    // The cell element, so a split run and an equivalent decimal are the same number.
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Row=2][@Col=3]",
        value: 437.8,
        tolerance: 0.001,
      },
      true,
    ],
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Row=5][@Col=3]",
        value: 437.8,
        tolerance: 0.001,
      },
      true,
    ],
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Row=5][@Col=3]",
        value: 437.89,
        tolerance: 0.001,
      },
      false,
    ],
    [
      {
        kind: "value_equals",
        file: "Documents/budget.xml",
        pointer: "/root/children/[name=Cell][@Row=6][@Col=3]",
        value: 400,
        tolerance: 0.001,
      },
      false,
    ],
    // A cut view dropped the text between 437. and 8. The joined numeral is not the file's number.
    [
      {
        kind: "value_equals",
        file: "Documents/cut-number.xml",
        pointer: "/root",
        value: 437.8,
        tolerance: 0.001,
      },
      false,
    ],
    // A JSON object shaped like an element is not a cell's text.
    [
      {
        kind: "value_equals",
        file: settings,
        pointer: "/shaped",
        value: 437.8,
        tolerance: 0.001,
      },
      false,
    ],
  ];

const meeting = "Documents/meeting.xml";
const paragraph = (id: string) => `/root/children/[name=p][@id=${id}]`;

/**
 * Strings of an XML view that are no text of the document: a tag name, the
 * DOCTYPE's fields. Each holds the value checked, and each fails; an
 * attribute's value in an archive entry is text and passes.
 */
const METADATA_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] = [
  [valueCheck("text_equals", meeting, "/root/name", "doc"), false],
  [
    valueCheck("text_contains", meeting, `${paragraph("time")}/name`, "p"),
    false,
  ],
  [
    valueCheck("text_equals", meeting, "/doctype/system_id", "meeting.dtd"),
    false,
  ],
  [valueCheck("text_equals", meeting, "/doctype/name", "doc"), false],
  [
    valueCheck(
      "text_equals",
      plate,
      "/entries/[name=Document.xml]/view/root/name",
      "Document",
    ),
    false,
  ],
  [
    valueCheck(
      "text_equals",
      plate,
      `${objects}/[name=Object][@name=Hole]/attributes/type`,
      "Part::Cylinder",
    ),
    true,
  ],
];

/** An element's whole text, its runs and descendants included, compared or searched, exactly or with whitespace collapsed. */
const TEXT_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] = [
  [
    valueCheck(
      "text_equals",
      meeting,
      paragraph("time"),
      "Starts at 3:30 today.",
    ),
    true,
  ],
  [
    valueCheck("text_equals", meeting, paragraph("time"), "Starts at 3:30"),
    false,
  ],
  [valueCheck("text_contains", meeting, paragraph("time"), "3:30"), true],
  [valueCheck("text_contains", meeting, paragraph("time"), "3:45"), false],
  [
    {
      kind: "text_equals",
      file: meeting,
      pointer: paragraph("spaced"),
      value: "Doors open early",
      normalize_whitespace: true,
    },
    true,
  ],
  [
    valueCheck("text_equals", meeting, paragraph("spaced"), "Doors open early"),
    false,
  ],
  [
    {
      kind: "text_contains",
      file: meeting,
      pointer: paragraph("spaced"),
      value: "open\n early",
      normalize_whitespace: true,
    },
    true,
  ],
  [
    valueCheck("text_contains", meeting, paragraph("spaced"), "open early"),
    false,
  ],
  [valueCheck("text_equals", meeting, paragraph("empty"), ""), true],
  [valueCheck("text_equals", meeting, paragraph("deep"), "xyz"), true],
  [
    valueCheck(
      "text_equals",
      meeting,
      `${paragraph("time")}/children/0`,
      "Starts at ",
    ),
    true,
  ],
  [valueCheck("text_equals", meeting, "/root/attributes/lang", "en"), true],
  [valueCheck("text_equals", meeting, "/root/attributes", "en"), false],
  ...METADATA_CASES,
  [valueCheck("text_equals", meeting, paragraph("gone"), "x"), false],
  [valueCheck("text_equals", absent, "/root", ""), false],
  [valueCheck("text_equals", settings, "/tags/0", "a"), false],
  [valueCheck("text_contains", todo, "/lines/0", "b"), false],
  [
    valueCheck("text_equals", "Documents/cut.xml", "/root/children/0", ""),
    false,
  ],
  [
    valueCheck("text_equals", "Documents/cut.xml", "/root/children/1", "kept"),
    true,
  ],
  [
    valueCheck(
      "text_contains",
      "Documents/cut.xml",
      "/root/children/[name=p]",
      "x",
    ),
    false,
  ],
  [
    valueCheck(
      "text_equals",
      plate,
      "/entries/[name=Document.xml]/view/root",
      "saved by hand",
    ),
    true,
  ],
  [
    valueCheck("text_equals", plate, "/entries/[name=empty.json]/view/x", "x"),
    false,
  ],
  [valueCheck("text_equals", plate, "/entries/0/name", "Document.xml"), false],
  [
    valueCheck(
      "text_equals",
      plate,
      "/entries/[name=thumbnails~1Thumbnail.png]/view",
      "",
    ),
    false,
  ],
  [
    valueCheck(
      "text_equals",
      "Documents/listing.zip",
      "/entries/1/view/root",
      "",
    ),
    false,
  ],
  [valueCheck("text_equals", "Documents/photo.png", "/root", ""), false],
  [
    valueCheck(
      "text_contains",
      "Documents/cut.xml",
      "/root/children/2",
      "later",
    ),
    false,
  ],
  [
    valueCheck(
      "text_equals",
      "Documents/listing.zip",
      "/entries/1/view/root/children/2",
      "later",
    ),
    false,
  ],
];

/** Failures a cut view may have caused, which both evaluators fail alike and REA marks undecided. */
const CUT_VIEW_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] = [
  [{ kind: "lines_present", file: "Documents/long.txt", lines: ["z"] }, false],
  [{ kind: "row_present", file: db, table: "big", where: { id: 9 } }, false],
  [valueCheck("value_equals", "Documents/long.txt", "/lines/5500", "z"), false],
  [
    valueCheck(
      "value_equals",
      "Documents/many.zip",
      "/entries/1100/name",
      "a.txt",
    ),
    false,
  ],
  [valueCheck("text_contains", "Documents/cut.xml", "/root", "gone"), false],
  [valueCheck("text_contains", "Documents/cut.xml", "/root", "kept"), false],
  [
    valueCheck("text_equals", "Documents/cut.xml", "/root/children/5", "x"),
    false,
  ],
  [
    valueCheck(
      "text_contains",
      "Documents/many.zip",
      "/entries/1100/view/root",
      "x",
    ),
    false,
  ],
];

const budget = "Documents/Budget.gnumeric";

/** A gzip file's document checked as the document, and one past the limits or damaged read by no check. */
const GZIP_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] = [
  [
    {
      kind: "value_equals",
      file: budget,
      pointer: "/root/children/[name=gnm:Cell][@Row=1][@Col=2]/children/0",
      value: 437.8,
      tolerance: 0.001,
    },
    true,
  ],
  [
    valueCheck(
      "text_equals",
      budget,
      "/root/children/[name=gnm:Name]",
      "Budget",
    ),
    true,
  ],
  [{ kind: "lines_present", file: budget, lines: ["Budget"] }, false],
  [
    {
      kind: "value_absent",
      file: "Documents/bomb.gnumeric",
      pointer: "/root/attributes/x",
    },
    false,
  ],
  [
    valueCheck("text_contains", "Documents/damaged.gnumeric", "/root", "x"),
    false,
  ],
  [{ kind: "file_present", file: "Documents/damaged.gnumeric" }, true],
];

const flyer = "Documents/flyer.sla";
const headline =
  "/root/children/[name=DOCUMENT]/children/[name=PAGEOBJECT][@ANNAME=Headline]";
const body =
  "/root/children/[name=DOCUMENT]/children/[name=PAGEOBJECT][@ANNAME=Body]";

/** Text joined from one attribute's values on an element and its descendants, its text nodes left out. */
const ATTRIBUTE_TEXT_CASES: readonly (readonly [
  DesktopTaskCheckInput,
  boolean,
])[] = [
  [
    {
      kind: "text_equals",
      file: flyer,
      pointer: headline,
      value: "Spring Fair",
      text_attribute: "CH",
    },
    true,
  ],
  [
    {
      kind: "text_equals",
      file: flyer,
      pointer: headline,
      value: "Spring Fete",
      text_attribute: "CH",
    },
    false,
  ],
  [
    {
      kind: "text_contains",
      file: flyer,
      pointer: headline,
      value: "typed",
      text_attribute: "CH",
    },
    false,
  ],
  [valueCheck("text_equals", flyer, headline, "typed"), true],
  [
    {
      kind: "text_equals",
      file: flyer,
      pointer: body,
      value: "Doors open at noon",
      text_attribute: "CH",
      normalize_whitespace: true,
    },
    true,
  ],
  [
    {
      kind: "text_contains",
      file: flyer,
      pointer: body,
      value: "open  at",
      text_attribute: "CH",
    },
    true,
  ],
  [
    {
      kind: "text_equals",
      file: plate,
      pointer: `${objects}/[name=Object][@name=Hole]`,
      value: "HoleRadius",
      text_attribute: "name",
    },
    true,
  ],
  [
    {
      kind: "text_equals",
      file: flyer,
      pointer: `${headline}/attributes/ANNAME`,
      value: "Headline",
      text_attribute: "CH",
    },
    false,
  ],
  [
    {
      kind: "text_equals",
      file: settings,
      pointer: "/tags",
      value: "ab",
      text_attribute: "CH",
    },
    false,
  ],
  [
    {
      kind: "text_contains",
      file: "Documents/cut.xml",
      pointer: "/root",
      value: "1",
      text_attribute: "id",
    },
    false,
  ],
];

const contacts = ".local/share/osmo/contacts_records.xml";
const ledger = "Documents/ledger.json";

/** Members named by a child element's text, its whitespace collapsed, alone or with other conditions. */
const CHILD_TEXT_CASES: readonly (readonly [DesktopTaskCheckInput, boolean])[] =
  [
    [
      {
        kind: "member_count",
        file: "Documents/placed-notes.xml",
        pointer: "/root/children",
        matching: "[name=text][>text()=Buy eggs]",
        equals: 1,
      },
      true,
    ],
    [
      {
        kind: "member_count",
        file: "Documents/placed-notes.xml",
        pointer: "/root/children",
        matching: "[name=text][>text()=eggs]",
        at_least: 1,
      },
      false,
    ],
    [
      {
        kind: "member_count",
        file: "Documents/people.xml",
        pointer: "/root/children",
        matching: "[>details=Alpha٢٠٢٦-١١-٠٧T١٠:١٢:٠٠Z]",
        equals: 1,
      },
      true,
    ],
    [
      {
        kind: "member_count",
        file: "Documents/people.xml",
        pointer: "/root/children",
        matching: "[>date=2026-11-07T10:12:00Z]",
        equals: 1,
      },
      true,
    ],
    [
      {
        kind: "member_count",
        file: "Documents/people.xml",
        pointer: "/root/children",
        matching: "[>details=Delphine]",
        equals: 1,
      },
      true,
    ],
    [
      {
        kind: "member_count",
        file: "Documents/people.xml",
        pointer: "/root/children",
        matching: "[>date=1999-01-01T00:00:00Z]",
        equals: 1,
      },
      false,
    ],
    [
      valueCheck(
        "text_equals",
        contacts,
        "/root/children/[name=contact][>first_name=Bastien]/children/[name=last_name]",
        "Roy",
      ),
      true,
    ],
    [
      valueCheck(
        "value_equals",
        contacts,
        "/root/children/[name=contact][>first_name=Delphine][>last_name=Abara]/children/1/children/0",
        "Abara",
      ),
      true,
    ],
    [
      {
        kind: "value_absent",
        file: contacts,
        pointer: "/root/children/[name=contact][>first_name=Delphine]",
      },
      false,
    ],
    [
      {
        kind: "value_absent",
        file: contacts,
        pointer: "/root/children/[name=contact][>first_name=Zoe]",
      },
      true,
    ],
    [
      {
        kind: "value_absent",
        file: contacts,
        pointer: "/root/children/[name=contact][>first_name=Zoe]/children",
      },
      false,
    ],
    [
      valueCheck(
        "value_equals",
        contacts,
        "/root/children/[name=group][>first_name=Delphine]/name",
        "group",
      ),
      true,
    ],
    [
      {
        kind: "value_absent",
        file: contacts,
        pointer: "/root/children/[>first_name]/name",
      },
      false,
    ],
    [
      {
        kind: "value_absent",
        file: settings,
        pointer: "/tags/[>a=a]",
      },
      true,
    ],
    [
      {
        kind: "value_absent",
        file: "Documents/cut.xml",
        pointer: "/root/children/[name=p][>q=x]",
      },
      false,
    ],
  ];

const books = "Documents/reading-list.trln";
const glade = "Documents/feedback.glade";

/**
 * Members named by a path inside them of up to three steps: in JSON the string
 * at those keys, compared whole; in XML a descendant element's text, its
 * whitespace collapsed, or with `NAME@ATTR` last its attribute.
 */
const INSIDE_PATH_CASES: readonly (readonly [
  DesktopTaskCheckInput,
  boolean,
])[] = [
  [
    valueCheck(
      "value_equals",
      "Documents/plate.FCStd",
      "/entries/[>name=Document.xml]/format",
      "xml",
    ),
    true,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/plate.FCStd",
      pointer: "/entries/[>name=Document.xml]/view/root/children",
      matching: "[>Property/Float@value=5.0000000000000000]",
      equals: 1,
    },
    true,
  ],
  [
    valueCheck(
      "text_equals",
      "Documents/plate.FCStd",
      "/entries/[>name=Document.xml]/view/root/children/[>Property~1Float@value=5.0000000000000000]/children/[name=Property]/children/[name=Float]/attributes/value",
      "5.0000000000000000",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      "Documents/plate.FCStd",
      "/entries/[>name=Document.xml]/view/root/children/[>Property~1Float@value=5.0000000000000000]/name",
      "Object",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      "Documents/shaped.zip",
      "/entries/[>name=a.json]/view/nodes/[>data~1Title=New]/data/Title",
      "New",
    ),
    true,
  ],
  [
    {
      kind: "value_absent",
      file: books,
      pointer: "/nodes/[>data~1Title=The Silk Roads]",
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: books,
      pointer: "/nodes",
      matching: "[>data/Title=The Silk Roads]",
      equals: 1,
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: "Documents/shaped.zip",
      pointer: "/entries/[name=a.json]/view/nodes/[>data~1Title=New]",
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/shaped.zip",
      pointer: "/entries/[name=a.json]/view/nodes",
      matching: "[>data/Title=New]",
      equals: 1,
    },
    true,
  ],
  [
    valueCheck(
      "value_equals",
      books,
      "/nodes/[format=BOOK][>data~1Title=The Silk Roads]/data/Author",
      "Peter Frankopan",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      books,
      "/nodes/[>data~1Title=The Guns of August]/data/Year",
      "1962",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      books,
      "/nodes/[>format=CATEGORY]/data/NAME",
      "History",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      books,
      "/nodes/[>data~1Title~1text=Margins]/format",
      "NOTE",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      books,
      "/nodes/[>meta~1a~01b=tilde]/format",
      "NOTE",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      books,
      "/nodes/[>meta~1@type=Note]/format",
      "NOTE",
    ),
    true,
  ],
  [
    {
      kind: "value_absent",
      file: books,
      pointer: "/nodes/[>meta~1x~1y=slash]",
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: books,
      pointer: "/nodes/[>data~1Subtitle=The Silk Roads]",
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: books,
      pointer: "/nodes/[>data~1Subtitle=The Silk Roads]/uid",
    },
    false,
  ],
  [
    { kind: "value_absent", file: books, pointer: "/nodes/[>data~1Pages=636]" },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: books,
      pointer: "/nodes/[>data~1Title=Margins]",
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: books,
      pointer: "/nodes/[>data~1Title~1text~1x=Margins]",
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: books,
      pointer: "/nodes",
      matching: "[format=BOOK][>data/Year=2015]",
      equals: 1,
    },
    true,
  ],
  [
    {
      kind: "text_equals",
      file: glade,
      pointer:
        "/root/children/[name=child][>object@id=submit_button]/children/[name=object]/children/[name=property][@name=label]",
      value: "Send Feedback",
      normalize_whitespace: true,
    },
    true,
  ],
  [
    valueCheck(
      "value_equals",
      glade,
      "/root/children/[>object~1property=Cancel]/children/[name=packing]/children/[name=property]/children/0",
      "0",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      glade,
      "/root/children/[>object~1property=Send Feedback]/children/[name=object]/attributes/id",
      "submit_button",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      glade,
      "/root/children/[>object~1property@translatable=yes]/children/[name=object]/attributes/id",
      "submit_button",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      glade,
      "/root/children/[>object~1child~1object@id=intro_label]/children/0/attributes/class",
      "GtkBox",
    ),
    true,
  ],
  [
    valueCheck(
      "value_equals",
      glade,
      "/root/children/[>object~1child~1object=Tell us]/children/0/attributes/class",
      "GtkBox",
    ),
    true,
  ],
  [
    {
      kind: "value_absent",
      file: glade,
      pointer: "/root/children/[>object@id=gone_button]",
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: glade,
      pointer: "/root/children/[>object@id~1property=Cancel]",
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: glade,
      pointer: "/root/children/[>object@class=GtkButton]",
    },
    false,
  ],
  [
    {
      kind: "value_absent",
      file: glade,
      pointer: "/root/children/[>object~1child~1object~1property=Tell us]",
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: glade,
      pointer: "/root/children",
      matching: "[name=child][>object@class=GtkButton]",
      equals: 2,
    },
    true,
  ],
  [
    {
      kind: "member_count",
      file: glade,
      pointer: "/root/children",
      matching: "[>packing/property@name=position][>object/property=Cancel]",
      equals: 1,
    },
    true,
  ],
  [
    {
      kind: "value_absent",
      file: "Documents/cut.xml",
      pointer: "/root/children/[name=p][>q~1r=x]",
    },
    false,
  ],
  [
    {
      kind: "value_absent",
      file: "Documents/cut.xml",
      pointer: "/root/children/[>q@id=x]",
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/cut.xml",
      pointer: "/root/children",
      matching: "[>q@id=x]",
      equals: 0,
    },
    false,
  ],
];

/** Counts of an array's members, every one or those a selector matches, decided only on an array the view holds whole. */
const MEMBER_COUNT_CASES: readonly (readonly [
  DesktopTaskCheckInput,
  boolean,
])[] = [
  [
    {
      kind: "member_count",
      file: "Documents/cut.xml",
      pointer: "/root/missing",
      equals: 0,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/listing.zip",
      pointer: "/entries/1/view/root/missing",
      equals: 0,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: contacts,
      pointer: "/root/children",
      matching: "[name=contact]",
      equals: 3,
    },
    true,
  ],
  [
    {
      kind: "member_count",
      file: contacts,
      pointer: "/root/children",
      matching: "[name=contact][>first_name=Delphine]",
      equals: 2,
    },
    true,
  ],
  [
    {
      kind: "member_count",
      file: contacts,
      pointer: "/root/children",
      matching: "[>first_name=Delphine]",
      at_most: 2,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: meeting,
      pointer: `${paragraph("time")}/children`,
      equals: 5,
    },
    true,
  ],
  [
    {
      kind: "member_count",
      file: meeting,
      pointer: `${paragraph("time")}/children`,
      matching: "[name=c]",
      equals: 2,
    },
    true,
  ],
  [
    {
      kind: "member_count",
      file: settings,
      pointer: "/tags",
      at_least: 3,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: plate,
      pointer: objects,
      matching: "[name=Object][@type=Part::Box]",
      equals: 2,
    },
    true,
  ],
  [
    { kind: "member_count", file: settings, pointer: "/size", equals: 0 },
    false,
  ],
  [
    { kind: "member_count", file: settings, pointer: "/missing", equals: 0 },
    false,
  ],
  [
    {
      kind: "member_count",
      file: contacts,
      pointer: "/root/children/[name=contact][>first_name=Zoe]/children",
      equals: 0,
    },
    false,
  ],
  [{ kind: "member_count", file: absent, pointer: "/x", equals: 0 }, false],
  [{ kind: "member_count", file: ledger, pointer: "", equals: 3 }, true],
  [
    {
      kind: "member_count",
      file: ledger,
      pointer: "",
      matching: "[payee=Grocer]",
      equals: 2,
    },
    true,
  ],
  [
    {
      kind: "member_count",
      file: ledger,
      pointer: "",
      matching: "[payee=Rent]",
      at_least: 2,
    },
    false,
  ],
  [{ kind: "member_count", file: settings, pointer: "", equals: 0 }, false],
  [
    {
      kind: "member_count",
      file: "Documents/cut.xml",
      pointer: "/root/children",
      at_least: 1,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/many.zip",
      pointer: "/entries",
      at_least: 1,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/listing.zip",
      pointer: "/entries/1/view/root/children",
      equals: 1,
    },
    false,
  ],
  [
    {
      kind: "member_count",
      file: "Documents/listing.zip",
      pointer: "/entries/0/view",
      equals: 1,
    },
    false,
  ],
];

/** Every kind of check against those views, each with the outcome both evaluators must give. */
export const CHECK_CASES: readonly (readonly [
  DesktopTaskCheckInput,
  boolean,
])[] = [
  [{ kind: "file_present", file: todo }, true],
  [{ kind: "file_present", file: absent }, false],
  [{ kind: "file_absent", file: absent }, true],
  [{ kind: "file_absent", file: "Documents/huge.txt" }, false],
  [
    { kind: "lines_present", file: todo, lines: ["buy milk", "naïve café"] },
    true,
  ],
  [{ kind: "lines_present", file: todo, lines: ["buy eggs"] }, false],
  [{ kind: "lines_present", file: absent, lines: ["x"] }, false],
  [{ kind: "lines_present", file: settings, lines: ["x"] }, false],
  [{ kind: "lines_present", file: "Documents/long.txt", lines: ["a"] }, true],
  [{ kind: "lines_absent", file: todo, lines: ["buy eggs"] }, true],
  [
    { kind: "lines_absent", file: todo, lines: ["buy eggs", "buy bread"] },
    false,
  ],
  [{ kind: "lines_absent", file: "Documents/long.txt", lines: ["z"] }, false],
  [{ kind: "lines_absent", file: absent, lines: ["x"] }, true],
  [{ kind: "lines_absent", file: "Documents/huge.txt", lines: ["x"] }, false],
  [{ kind: "line_count", file: todo, exact: "buy milk", equals: 2 }, true],
  [{ kind: "line_count", file: todo, exact: "buy milk", at_least: 3 }, false],
  [{ kind: "line_count", file: todo, exact: "buy milk", at_most: 2 }, true],
  [{ kind: "line_count", file: todo, contains: "buy", equals: 3 }, true],
  [{ kind: "line_count", file: todo, contains: "MILK", equals: 0 }, true],
  [{ kind: "line_count", file: todo, contains: "IRCL", equals: 1 }, true],
  [{ kind: "line_count", file: todo, contains: "ïve caf", equals: 1 }, true],
  [{ kind: "line_count", file: todo, contains: "milk", at_least: 3 }, false],
  [{ kind: "line_count", file: todo, contains: "(a+)+$", equals: 0 }, true],
  [
    { kind: "line_count", file: "Documents/long.txt", exact: "a", at_least: 1 },
    false,
  ],
  [{ kind: "line_count", file: absent, exact: "x", equals: 0 }, true],
  [
    valueCheck(
      "value_equals",
      ".config/notes/layout.xml",
      "/root/attributes/width",
      "80",
    ),
    true,
  ],
  [
    valueCheck("value_equals", ".config/notes/layout.xml", "/root/attributes", {
      width: "80",
    }),
    false,
  ],
  [
    valueCheck(
      "value_equals",
      ".local/share/notes/notes.db",
      "/tables/big/rows",
      [[1]],
    ),
    false,
  ],
  [valueCheck("value_equals", settings, "/wrap", true), true],
  [valueCheck("value_equals", settings, "/wrap", 1), false],
  [valueCheck("value_equals", settings, "/zero", false), false],
  [valueCheck("value_equals", settings, "/size", 12), true],
  [valueCheck("value_equals", settings, "/ratio", 0.5), true],
  [valueCheck("value_equals", settings, "/tags", ["a", "b"]), true],
  [valueCheck("value_equals", settings, "/tags", ["b", "a"]), false],
  [
    valueCheck("value_equals", settings, "/shaped", {
      children: ["437.8"],
      attributes: {},
      name: "Cell",
    }),
    true,
  ],
  [
    valueCheck("value_equals", settings, "/shaped", {
      children: ["437.8"],
      attributes: [],
      name: "Cell",
    }),
    false,
  ],
  [valueCheck("value_equals", settings, "/tags/1", "b"), true],
  [valueCheck("value_equals", settings, "/tags/01", "b"), false],
  [valueCheck("value_equals", settings, "/a~1b/~0k", null), true],
  [valueCheck("value_equals", settings, "/a~1b", { "~k": null }), true],
  [valueCheck("value_equals", settings, "/a~1b", {}), false],
  [
    valueCheck(
      "value_equals",
      ".config/notes/app.ini",
      "/groups/ui/wrap",
      "false",
    ),
    true,
  ],
  [valueCheck("value_equals", db, "/tables/notes/rows/1/1", "b"), true],
  [valueCheck("value_equals", "Documents/photo.png", "/x", 1), false],
  [valueCheck("value_equals", "Documents/huge.txt", "/x", 1), false],
  [{ kind: "value_absent", file: settings, pointer: "/missing" }, true],
  [{ kind: "value_absent", file: settings, pointer: "/tags/2" }, true],
  [{ kind: "value_absent", file: settings, pointer: "/wrap" }, false],
  [{ kind: "value_absent", file: absent, pointer: "/x" }, true],
  [
    {
      kind: "value_absent",
      file: ".config/notes/layout.xml",
      pointer: "/root/attributes/height",
    },
    false,
  ],
  [
    {
      kind: "row_present",
      file: db,
      table: "notes",
      where: { body: "b", done: 1 },
    },
    true,
  ],
  [
    {
      kind: "row_present",
      file: db,
      table: "notes",
      where: { body: "b", done: true },
    },
    false,
  ],
  [
    { kind: "row_present", file: db, table: "notes", where: { body: "c" } },
    false,
  ],
  [
    { kind: "row_present", file: db, table: "notes", where: { colour: "red" } },
    false,
  ],
  [{ kind: "row_present", file: db, table: "broken", where: { id: 1 } }, false],
  [{ kind: "row_present", file: db, table: "big", where: { id: 1 } }, true],
  [
    {
      kind: "row_present",
      file: ".local/share/notes/cut.db",
      table: "notes",
      where: { id: 1 },
    },
    false,
  ],
  [
    { kind: "row_present", file: todo, table: "notes", where: { id: 1 } },
    false,
  ],
  [
    { kind: "row_absent", file: db, table: "notes", where: { body: "c" } },
    true,
  ],
  [{ kind: "row_absent", file: db, table: "notes", where: { id: 1 } }, false],
  [{ kind: "row_absent", file: db, table: "big", where: { id: 9 } }, false],
  [{ kind: "row_absent", file: db, table: "gone", where: { id: 1 } }, true],
  [
    { kind: "row_absent", file: absent, table: "notes", where: { id: 1 } },
    true,
  ],
  [{ kind: "row_count", file: db, table: "notes", equals: 2 }, true],
  [
    {
      kind: "row_count",
      file: db,
      table: "notes",
      where: { done: 1 },
      equals: 1,
    },
    true,
  ],
  [{ kind: "row_count", file: db, table: "notes", at_least: 3 }, false],
  [{ kind: "row_count", file: db, table: "big", at_least: 1 }, false],
  [{ kind: "row_count", file: absent, table: "notes", equals: 0 }, true],
  ...SELECTOR_CASES,
  ...TOLERANCE_CASES,
  ...TEXT_CASES,
  ...CUT_VIEW_CASES,
  ...GZIP_CASES,
  ...ATTRIBUTE_TEXT_CASES,
  ...CHILD_TEXT_CASES,
  ...MEMBER_COUNT_CASES,
  ...INSIDE_PATH_CASES,
];
