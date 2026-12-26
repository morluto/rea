import type { JsonValue } from "../../src/domain/jsonValue.js";
import type { TimedCaptureRow } from "./analysisView.js";
import { bookClock } from "./environmentStateWrites.js";

type Entity = Record<string, JsonValue>;

const label = (
  id: number,
  name: string,
  fields: { readonly description?: string; readonly color?: string } = {},
): Entity => ({
  id,
  name,
  description: fields.description ?? "",
  color: fields.color ?? "",
  icon: "",
});

const KITCHEN = label(1, "Kitchen", { description: "Pots", color: "#aa3300" });
const TOOLS = label(2, "Tools");

const formBody = (entity: Entity): Entity => {
  const { id: _id, ...sent } = entity;
  return sent;
};

export const formLabelRows = (
  icons: readonly [JsonValue, JsonValue] = ["", ""],
): TimedCaptureRow[] => {
  const garden = label(3, "Garden", { description: "Seeds" });
  const attic = label(4, "Attic", { color: "#00aa44" });
  return [
    ["GET", "/api/labels", [KITCHEN, TOOLS]],
    ["GET", "/api/labels/1", KITCHEN],
    ["GET", "/api/labels/2", TOOLS],
    [
      "POST",
      "/api/labels",
      garden,
      201,
      { ...formBody(garden), icon: icons[0] },
    ],
    ["GET", "/api/labels/3", garden],
    ["GET", "/api/labels", [garden, KITCHEN, TOOLS]],
    ["POST", "/api/labels", attic, 201, { ...formBody(attic), icon: icons[1] }],
    ["GET", "/api/labels/4", attic],
    ["GET", "/api/labels", [attic, garden, KITCHEN, TOOLS]],
  ];
};

export const RENAMED_LABEL_ROWS: readonly TimedCaptureRow[] = (() => {
  const rows = formLabelRows();
  const zinc = { ...KITCHEN, name: "Zinc" };
  const [attic, garden] = [
    label(4, "Attic", { color: "#00aa44" }),
    label(3, "Garden", { description: "Seeds" }),
  ];
  return [
    ...rows,
    ["PATCH", "/api/labels/1", zinc, 200, { name: "Zinc" }],
    ["GET", "/api/labels/1", zinc],
    ["GET", "/api/labels", [attic, garden, TOOLS, zinc]],
  ];
})();

const page = (results: readonly Entity[]): Entity => ({
  count: results.length,
  next: null,
  previous: null,
  all: results.map((entity) => entity["id"]!),
  results: [...results],
});

export const LISTED_ID_ROWS: readonly TimedCaptureRow[] = (() => {
  const harbour = label(3, "Harbour");
  const quarry = label(4, "Quarry");
  return [
    ["GET", "/api/tags/", page([KITCHEN, TOOLS])],
    ["GET", "/api/tags/1/", KITCHEN],
    ["POST", "/api/tags/", harbour, 201, { name: "Harbour" }],
    ["GET", "/api/tags/3/", harbour],
    ["GET", "/api/tags/", page([harbour, KITCHEN, TOOLS])],
    ["POST", "/api/tags/", quarry, 201, { name: "Quarry" }],
    ["GET", "/api/tags/4/", quarry],
    ["GET", "/api/tags/", page([harbour, KITCHEN, quarry, TOOLS])],
  ];
})();

const folder = (id: number, title: string, version = 1): Entity => ({
  id,
  title,
  version,
});

export const TITLE_ORDER_ROWS: readonly TimedCaptureRow[] = (() => {
  const rota = folder(1, "Lighthouse Rota");
  const alpha = folder(2, "Scratch Alpha");
  const beta = folder(3, "Scratch Beta");
  const renamed = folder(3, "Beta Renamed", 2);
  return [
    ["GET", "/api/folders", [rota]],
    ["GET", "/api/folders/1", rota],
    ["POST", "/api/folders", alpha, 200, { title: "Scratch Alpha" }],
    ["GET", "/api/folders/2", alpha],
    ["GET", "/api/folders", [rota, alpha]],
    ["POST", "/api/folders", beta, 200, { title: "Scratch Beta" }],
    ["GET", "/api/folders/3", beta],
    ["GET", "/api/folders", [rota, alpha, beta]],
    [
      "PUT",
      "/api/folders/3",
      renamed,
      200,
      { title: "Beta Renamed", version: 1 },
    ],
    ["GET", "/api/folders/3", renamed],
    ["GET", "/api/folders", [renamed, rota, alpha]],
  ];
})();

const OWNER = {
  id: 1,
  name: "Rea Admin",
  created: "2026-10-01T09:00:00Z",
};

const unloaded = (entity: Entity, at: number): Entity => ({
  ...entity,
  assignees: [],
  owner: { id: 1, name: "", created: "0001-01-01T00:00:00Z" },
  created: bookClock(at).replace("Z", ".123456789Z"),
});

const task = (id: number, title: string, at: number): Entity => ({
  id,
  title,
  done: false,
  assignees: null,
  owner: OWNER,
  created: bookClock(at),
});

export const UNLOADED_ANSWER_ROWS: readonly TimedCaptureRow[] = (() => {
  const seed = task(1, "Trim the wicks", 0);
  const first = task(2, "Order lamp oil", 2);
  const second = task(3, "Paint the rail", 5);
  const done = { ...first, done: true };
  return [
    ["GET", "/api/tasks", [seed]],
    ["GET", "/api/tasks/1", seed],
    [
      "POST",
      "/api/tasks",
      unloaded(first, 2),
      201,
      { title: "Order lamp oil" },
    ],
    ["GET", "/api/tasks/2", first],
    ["GET", "/api/tasks", [seed, first]],
    [
      "POST",
      "/api/tasks",
      unloaded(second, 5),
      201,
      { title: "Paint the rail" },
    ],
    ["GET", "/api/tasks/3", second],
    ["GET", "/api/tasks", [seed, first, second]],
    ["PATCH", "/api/tasks/2", { ...done, assignees: [] }, 200, { done: true }],
    ["GET", "/api/tasks/2", done],
    ["GET", "/api/tasks", [seed, done, second]],
  ];
})();

export const PARTIAL_OWNER_ROWS: readonly TimedCaptureRow[] = (() => {
  const seed = task(1, "Trim the wicks", 0);
  const first = task(2, "Order lamp oil", 2);
  const second = task(3, "Paint the rail", 5);
  const answered = (entity: Entity): Entity => ({
    ...entity,
    owner: { id: 1 },
  });
  return [
    ["GET", "/api/tasks", [seed]],
    ["GET", "/api/tasks/1", seed],
    ["POST", "/api/tasks", answered(first), 201, { title: "Order lamp oil" }],
    ["GET", "/api/tasks/2", first],
    ["GET", "/api/tasks", [seed, first]],
    ["POST", "/api/tasks", answered(second), 201, { title: "Paint the rail" }],
    ["GET", "/api/tasks/3", second],
    ["GET", "/api/tasks", [seed, first, second]],
  ];
})();

const painted = (id: number, name: string, color: string, text: string) => ({
  id,
  name,
  color,
  text_color: text,
});

export const DERIVED_TEXT_ROWS: readonly TimedCaptureRow[] = (() => {
  const seed = painted(1, "Inbox", "#2a9d8f", "#ffffff");
  const light = painted(2, "Light", "#a8dadc", "#000000");
  const dark = painted(3, "Dark", "#264653", "#ffffff");
  const { id: _light, text_color: _lightText, ...lightSent } = light;
  const { id: _dark, text_color: _darkText, ...darkSent } = dark;
  return [
    ["GET", "/api/tags", [seed]],
    ["GET", "/api/tags/1", seed],
    ["POST", "/api/tags", light, 201, lightSent],
    ["GET", "/api/tags/2", light],
    ["GET", "/api/tags", [seed, light]],
    ["POST", "/api/tags", dark, 201, darkSent],
    ["GET", "/api/tags/3", dark],
    ["GET", "/api/tags", [seed, light, dark]],
    ["DELETE", "/api/tags/2", "", 204],
    ["GET", "/api/tags/2", { detail: "Not found." }, 404],
    ["DELETE", "/api/tags/3", "", 204],
    ["GET", "/api/tags/3", { detail: "Not found." }, 404],
    ["GET", "/api/tags", [seed]],
  ];
})();

const contact = (
  id: number,
  fields: {
    readonly firstName: string | null;
    readonly lastName: string;
    readonly email: string | null;
  },
): Entity => ({
  id,
  ...fields,
  emailOptedOut: fields.email === null ? null : false,
});

export const MINIMAL_CONTACT_ROWS: readonly TimedCaptureRow[] = (() => {
  const seed = contact(1, {
    firstName: "Ada",
    lastName: "Finch",
    email: "ada@example.test",
  });
  const full = contact(2, {
    firstName: "Tomas",
    lastName: "Vey",
    email: "tomas@example.test",
  });
  const minimal = contact(3, {
    firstName: null,
    lastName: "Okafor",
    email: null,
  });
  const sent = ({ id: _id, ...members }: Entity) => members;
  return [
    ["GET", "/api/contacts", [seed]],
    ["GET", "/api/contacts/1", seed],
    ["POST", "/api/contacts", full, 201, sent(full)],
    ["GET", "/api/contacts/2", full],
    ["GET", "/api/contacts", [seed, full]],
    ["POST", "/api/contacts", minimal, 201, sent(minimal)],
    ["GET", "/api/contacts/3", minimal],
    ["GET", "/api/contacts", [seed, full, minimal]],
  ];
})();

export const BULK_RENAMED_LABEL_ROWS: readonly TimedCaptureRow[] = (() => {
  const rows = formLabelRows();
  const [attic, garden] = [
    label(4, "Attic", { color: "#00aa44" }),
    label(3, "Garden", { description: "Seeds" }),
  ];
  const zinc = { ...KITCHEN, name: "Zinc" };
  return [
    ...rows,
    ["PATCH", "/api/labels", [zinc], 200, [{ id: 1, name: "Zinc" }]],
    ["GET", "/api/labels/1", zinc],
    ["GET", "/api/labels", [attic, garden, TOOLS, zinc]],
  ];
})();

export const NOTE_DEFAULT_ROWS: readonly TimedCaptureRow[] = (() => {
  const note = (id: number, name: string, text: string | null) => ({
    id,
    name,
    note: text,
  });
  const seed = note(1, "Seed", "kept");
  const first = note(2, "First", "text");
  const second = note(3, "Second", null);
  const third = note(4, "Third", "");
  return [
    ["GET", "/api/notes", [seed]],
    ["GET", "/api/notes/1", seed],
    ["POST", "/api/notes", first, 201, { name: "First", note: "text" }],
    ["GET", "/api/notes/2", first],
    ["GET", "/api/notes", [seed, first]],
    ["POST", "/api/notes", second, 201, { name: "Second", note: null }],
    ["GET", "/api/notes/3", second],
    ["GET", "/api/notes", [seed, first, second]],
    ["POST", "/api/notes", third, 201, { name: "Third" }],
    ["GET", "/api/notes/4", third],
    ["GET", "/api/notes", [seed, first, second, third]],
  ];
})();

export const ID_OR_TITLE_ROWS: readonly TimedCaptureRow[] = (() => {
  const [alpha, bravo] = [folder(1, "Alpha"), folder(2, "Bravo")];
  const [charlie, delta] = [folder(3, "Charlie"), folder(4, "Delta")];
  const renamed = folder(4, "Aardvark", 2);
  return [
    ["GET", "/api/folders", [alpha, bravo]],
    ["GET", "/api/folders/1", alpha],
    ["POST", "/api/folders", charlie, 200, { title: "Charlie" }],
    ["GET", "/api/folders/3", charlie],
    ["GET", "/api/folders", [alpha, bravo, charlie]],
    ["POST", "/api/folders", delta, 200, { title: "Delta" }],
    ["GET", "/api/folders/4", delta],
    ["GET", "/api/folders", [alpha, bravo, charlie, delta]],
    ["PUT", "/api/folders/4", renamed, 200, { title: "Aardvark", version: 1 }],
    ["GET", "/api/folders/4", renamed],
    ["GET", "/api/folders", [renamed, alpha, bravo, charlie]],
  ];
})();

export const CREATION_ORDER_ROWS: readonly TimedCaptureRow[] = (() => {
  const [alpha, bravo] = [folder(1, "Alpha"), folder(2, "Bravo")];
  const [zulu, charlie] = [folder(3, "Zulu"), folder(4, "Charlie")];
  const renamed = folder(3, "Aardvark", 2);
  return [
    ["GET", "/api/folders", [alpha, bravo]],
    ["GET", "/api/folders/1", alpha],
    ["POST", "/api/folders", zulu, 200, { title: "Zulu" }],
    ["GET", "/api/folders/3", zulu],
    ["GET", "/api/folders", [alpha, bravo, zulu]],
    ["POST", "/api/folders", charlie, 200, { title: "Charlie" }],
    ["GET", "/api/folders/4", charlie],
    ["GET", "/api/folders", [alpha, bravo, zulu, charlie]],
    ["PUT", "/api/folders/3", renamed, 200, { title: "Aardvark", version: 1 }],
    ["GET", "/api/folders/3", renamed],
    ["GET", "/api/folders", [renamed, alpha, bravo, charlie]],
  ];
})();

export const ECHOED_EMPTY_ROWS: readonly TimedCaptureRow[] = (() => {
  const tagged = (entity: Entity, tags: JsonValue): Entity => ({
    ...entity,
    tags,
  });
  const [kitchen, tools] = [tagged(KITCHEN, null), tagged(TOOLS, null)];
  const garden = tagged(label(3, "Garden"), null);
  const attic = tagged(label(4, "Attic"), []);
  return [
    ["GET", "/api/labels", [kitchen, tools]],
    ["GET", "/api/labels/1", kitchen],
    ["GET", "/api/labels/2", tools],
    ["POST", "/api/labels", garden, 201, formBody(garden)],
    ["GET", "/api/labels/3", garden],
    ["GET", "/api/labels", [garden, kitchen, tools]],
    ["POST", "/api/labels", attic, 201, formBody(attic)],
    ["GET", "/api/labels/4", attic],
    ["GET", "/api/labels", [attic, garden, kitchen, tools]],
  ];
})();

export const BULK_EMPTY_TAG_ROWS: readonly TimedCaptureRow[] = (() => {
  const tagged = (entity: Entity, tags: JsonValue): Entity => ({
    ...entity,
    tags,
  });
  const [kitchen, tools] = [tagged(KITCHEN, null), tagged(TOOLS, [])];
  const [larder, shed] = [
    { ...kitchen, name: "Larder" },
    { ...tools, name: "Shed" },
  ];
  return [
    ["GET", "/api/labels", [kitchen, tools]],
    ["GET", "/api/labels/1", kitchen],
    ["GET", "/api/labels/2", tools],
    [
      "PATCH",
      "/api/labels",
      [larder],
      200,
      [{ id: 1, name: "Larder", tags: null }],
    ],
    ["GET", "/api/labels/1", larder],
    ["PATCH", "/api/labels", [shed], 200, [{ id: 2, name: "Shed", tags: [] }]],
    ["GET", "/api/labels/2", shed],
    ["GET", "/api/labels", [larder, shed]],
  ];
})();

const shelved = (id: number, name: string, shelf: string): Entity => ({
  id,
  name,
  shelf,
});

export const SHELF_SORTED_ROWS: readonly TimedCaptureRow[] = (() => {
  const [alpha, bravo] = [shelved(1, "Alpha", "b"), shelved(2, "Bravo", "a")];
  const charlie = shelved(3, "Charlie", "a");
  const renamed = shelved(3, "Aardvark", "a");
  return [
    ["GET", "/api/books", [alpha, bravo]],
    ["GET", "/api/books?sort=-id", [bravo, alpha]],
    ["GET", "/api/books/1", alpha],
    ["GET", "/api/books/2", bravo],
    ["POST", "/api/books", charlie, 201, { name: "Charlie", shelf: "a" }],
    ["GET", "/api/books/3", charlie],
    ["GET", "/api/books?sort=shelf", [bravo, charlie, alpha]],
    ["PUT", "/api/books/3", renamed, 200, { name: "Aardvark", shelf: "a" }],
    ["GET", "/api/books/3", renamed],
    ["GET", "/api/books", [renamed, alpha, bravo]],
  ];
})();

export const UNSORTED_SEED_ROWS: readonly TimedCaptureRow[] = (() => {
  const [charlie, bravo, alpha] = [
    folder(1, "Charlie"),
    folder(2, "Bravo"),
    folder(3, "Alpha"),
  ];
  const renamed = folder(1, "Zulu", 2);
  return [
    ["GET", "/api/folders", [charlie, bravo, alpha]],
    ["GET", "/api/folders/1", charlie],
    ["PUT", "/api/folders/1", renamed, 200, { title: "Zulu", version: 1 }],
    ["GET", "/api/folders/1", renamed],
    ["GET", "/api/folders", [alpha, bravo, renamed]],
  ];
})();

export const UNPLACED_CREATE_ROWS: readonly TimedCaptureRow[] = (() => {
  const [alpha, bravo, delta] = [
    label(3, "Alpha"),
    label(1, "Bravo"),
    label(2, "Delta"),
  ];
  const charlie = label(4, "Charlie");
  const zulu = label(1, "Zulu");
  return [
    ["GET", "/api/labels", [alpha, bravo, delta]],
    ["GET", "/api/labels/1", bravo],
    ["POST", "/api/labels", charlie, 201, formBody(charlie)],
    ["GET", "/api/labels/4", charlie],
    ["PATCH", "/api/labels/1", zulu, 200, { name: "Zulu" }],
    ["GET", "/api/labels/1", zulu],
  ];
})();

export const CONFIRMED_RENAME_ROWS: readonly TimedCaptureRow[] = (() => {
  const [delta, bravo, alpha] = [
    folder(1, "Delta"),
    folder(2, "Bravo"),
    folder(3, "Alpha"),
  ];
  const aardvark = folder(3, "Aardvark", 2);
  const echo = folder(2, "Echo", 2);
  return [
    ["GET", "/api/folders", [delta, bravo, alpha]],
    ["GET", "/api/folders/1", delta],
    ["PUT", "/api/folders/3", aardvark, 200, { title: "Aardvark", version: 1 }],
    ["GET", "/api/folders/3", aardvark],
    ["GET", "/api/folders", [delta, bravo, aardvark]],
    ["PUT", "/api/folders/2", echo, 200, { title: "Echo", version: 1 }],
    ["GET", "/api/folders/2", echo],
    ["GET", "/api/folders", [aardvark, delta, echo]],
  ];
})();

export const SHELF_TIE_ROWS: readonly TimedCaptureRow[] = (() => {
  const [alpha, bravo] = [shelved(1, "Alpha", "a"), shelved(2, "Bravo", "a")];
  const zulu = shelved(1, "Zulu", "a");
  return [
    ["GET", "/api/books", [alpha, bravo]],
    ["GET", "/api/books?sort=-id", [bravo, alpha]],
    ["GET", "/api/books/1", alpha],
    ["GET", "/api/books/2", bravo],
    ["PUT", "/api/books/1", zulu, 200, { name: "Zulu", shelf: "a" }],
    ["GET", "/api/books/1", zulu],
    ["GET", "/api/books?sort=shelf", [bravo, zulu]],
    ["GET", "/api/books", [zulu, bravo]],
  ];
})();

export const SHELF_GUESS_ROWS: readonly TimedCaptureRow[] = (() => {
  const [alpha, bravo, delta] = [
    shelved(3, "Alpha", "b"),
    shelved(1, "Bravo", "a"),
    shelved(2, "Delta", "a"),
  ];
  const charlie = shelved(4, "Charlie", "c");
  const zulu = shelved(1, "Zulu", "a");
  return [
    ["GET", "/api/books", [alpha, bravo, delta]],
    ["GET", "/api/books?sort=-id", [alpha, delta, bravo]],
    ["GET", "/api/books/1", bravo],
    ["POST", "/api/books", charlie, 201, { name: "Charlie", shelf: "c" }],
    ["GET", "/api/books/4", charlie],
    ["PUT", "/api/books/1", zulu, 200, { name: "Zulu", shelf: "a" }],
    ["GET", "/api/books/1", zulu],
    ["GET", "/api/books?sort=shelf", [delta, zulu, alpha, charlie]],
  ];
})();

export const ID_SORTED_READ_ROWS: readonly TimedCaptureRow[] = (() => {
  const book = (id: number, name: string): Entity => ({ id, name });
  const [charlie, bravo, alpha] = [
    book(1, "Charlie"),
    book(2, "Bravo"),
    book(3, "Alpha"),
  ];
  const zulu = book(1, "Zulu");
  const yankee = book(2, "Yankee");
  return [
    ["GET", "/api/books", [charlie, bravo, alpha]],
    ["GET", "/api/books?sort=-id", [alpha, bravo, charlie]],
    ["GET", "/api/books/1", charlie],
    ["PUT", "/api/books/1", zulu, 200, { name: "Zulu" }],
    ["GET", "/api/books/1", zulu],
    ["GET", "/api/books?sort=id", [zulu, bravo, alpha]],
    ["PUT", "/api/books/2", yankee, 200, { name: "Yankee" }],
    ["GET", "/api/books/2", yankee],
    ["GET", "/api/books", [alpha, yankee, zulu]],
  ];
})();

export const UNSORTED_PENDING_ROWS: readonly TimedCaptureRow[] = (() => {
  const [echo, foxtrot, bravo, delta] = [
    folder(1, "Echo"),
    folder(2, "Foxtrot"),
    folder(3, "Bravo"),
    folder(4, "Delta"),
  ];
  const charlie = folder(1, "Charlie", 2);
  const alpha = folder(2, "Alpha", 2);
  return [
    ["GET", "/api/folders", [echo, foxtrot, bravo, delta]],
    ["GET", "/api/folders/1", echo],
    ["PUT", "/api/folders/1", charlie, 200, { title: "Charlie", version: 1 }],
    ["GET", "/api/folders/1", charlie],
    ["PUT", "/api/folders/2", alpha, 200, { title: "Alpha", version: 1 }],
    ["GET", "/api/folders/2", alpha],
    ["GET", "/api/folders", [alpha, bravo, charlie, delta]],
  ];
})();

const renamedTwice = (
  names: readonly [string, string, string],
  first: string,
  second: string,
): readonly TimedCaptureRow[] => {
  const seeds = names.map((name, index) => label(index + 1, name));
  const [, two, three] = seeds;
  const renamed = { ...seeds[0]!, name: first };
  const again = { ...seeds[0]!, name: second };
  return [
    ["GET", "/api/labels", seeds],
    ["GET", "/api/labels/1", seeds[0]!],
    ["PATCH", "/api/labels/1", renamed, 200, { name: first }],
    ["GET", "/api/labels/1", renamed],
    ["GET", "/api/labels", [renamed, two!, three!]],
    ["PATCH", "/api/labels/1", again, 200, { name: second }],
    ["GET", "/api/labels/1", again],
    ["GET", "/api/labels", [two!, three!, again]],
  ];
};

export const IN_PLACE_THEN_LAST_ROWS = renamedTwice(
  ["Bravo", "Alpha", "Charlie"],
  "Delta",
  "Zulu",
);

export const IN_PLACE_THEN_SORTED_ROWS = renamedTwice(
  ["Alpha", "Bravo", "Charlie"],
  "Zulu",
  "Delta",
);

export const ACTIVE_ON_READ_ROWS: readonly TimedCaptureRow[] = (() => {
  const user = (id: number, name: string, active: boolean): Entity => ({
    id,
    name,
    active,
  });
  const root = user(1, "Root", true);
  return [
    ["GET", "/api/users", [root]],
    ["GET", "/api/users/1", root],
    [
      "POST",
      "/api/users",
      user(2, "Ada", false),
      201,
      { name: "Ada", active: false },
    ],
    ["GET", "/api/users/2", user(2, "Ada", true)],
    ["GET", "/api/users", [root, user(2, "Ada", true)]],
  ];
})();
