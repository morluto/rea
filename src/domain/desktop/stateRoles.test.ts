import { describe, expect, it } from "vitest";

import type { DesktopApplicationCapture } from "./desktopCapture.js";
import {
  isApplicationDconfGroup,
  namedInTitles,
  roleFacts,
  stateReasons,
  stateRole,
  type DesktopRoleFacts,
} from "./stateRoles.js";

const desktopRoleFacts = (
  overrides: Partial<DesktopRoleFacts>,
): DesktopRoleFacts => ({
  home: "/home/ada",
  stateDirectories: [],
  stateTails: [],
  selectedRoots: [],
  selections: [],
  titles: [],
  openedFiles: new Set(),
  ...overrides,
});

type StateReason = Parameters<typeof stateRole>[0][number];

const OPENED = "opened_by_application";
const TITLE = "named_in_window_title";
const SELECTED = "selected_path";
const DIRECTORY = "state_directory";
const SERVICE = "desktop_service";

describe("stateRole", () => {
  it.each<[ReturnType<typeof stateRole>, readonly StateReason[]]>([
    ["application_state", [DIRECTORY]],
    ["application_state", ["dconf_application_keys", SERVICE]],
    ["application_state", [OPENED]],
    ["shared_desktop", [DIRECTORY, SERVICE]],
    ["shared_desktop", [SERVICE]],
    ["shared_desktop", [OPENED, SERVICE]],
    ["shared_desktop", [OPENED, TITLE, SELECTED, "desktop_trash"]],
    ["document", [TITLE]],
    ["document", [OPENED, TITLE]],
    ["document", [OPENED, SELECTED]],
    ["unrelated", []],
  ])("is %s for %j", (role, reasons) => {
    expect(stateRole(reasons)).toBe(role);
  });

  it.each([
    ["document", null],
    ["document", "Documents/Scores/Morning_Song.mscz"],
    ["document", "Documents/.household.gsb.lock"],
    ["document", "Documents/plan.vym.lock"],
    ["document", "Documents/household.gnucash.LCK"],
    ["document", "Documents/notes.lck"],
    ["application_state", ".config/MuseScore/MuseScore3.ini"],
    ["application_state", ".museScorerc"],
    ["application_state", "Documents/.~lock.today.txt#"],
    ["application_state", "Documents/lockfile"],
  ])("is %s for the selected file %s unless a title names it", (role, path) => {
    expect(stateRole([SELECTED], path)).toBe(role);
    expect(stateRole([SELECTED, TITLE], path)).toBe("document");
  });
});

const captureOf = (
  home: string,
  state: object,
  stateDirectories: readonly object[] = [],
) =>
  ({
    host: { home },
    application: { state_directories: stateDirectories },
    state,
    session: { windows: [], opened_files: [] },
  }) as unknown as DesktopApplicationCapture;

describe("roleFacts", () => {
  it("keeps a log the caller selected even when that path is also a state directory", () => {
    const home = "/home/ada";
    const log = `${home}/.notes.log`;
    const facts = roleFacts(
      captureOf(
        home,
        {
          content_roots: [log],
          state_directories: [log],
          selected_paths: [{ path: log, physical: log }],
        },
        [{ path: log }],
      ),
    );

    expect(facts.selectedRoots).toEqual([log]);
  });
});

describe("stateReasons", () => {
  it("matches a window title only where the file name stands on its own", () => {
    const facts = desktopRoleFacts({
      titles: ["*today.txt (~/Documents/plan.md) - Notes"],
    });
    const reasons = (path: string) => stateReasons(facts, path, [], false);

    expect(reasons("/home/ada/Documents/today.txt")).toEqual([
      "named_in_window_title",
    ]);
    expect(reasons("/home/ada/Documents/plan.md")).toEqual([
      "named_in_window_title",
    ]);
    expect(reasons("/home/ada/Documents/day.txt")).toEqual([]);
    expect(reasons("/home/ada/Documents/today.tx")).toEqual([]);
  });

  it.each([
    ["𐐀notes.txt", ["opened_by_application"]],
    ["notes.txt𐐀", ["opened_by_application"]],
    ["📄notes.txt", ["opened_by_application", "named_in_window_title"]],
    ["notes.txt📄", ["opened_by_application", "named_in_window_title"]],
  ])("attributes an opened file using the boundary in %s", (name, reasons) => {
    const path = "/home/ada/notes.txt";
    const facts = desktopRoleFacts({
      titles: [`${name} - Editor`],
      openedFiles: new Set([path]),
    });
    expect(stateReasons(facts, path, [], false)).toEqual(reasons);
  });

  it("names a file by its whole name or path, never by a folder segment, a cache or a dconf database", () => {
    const cherry = [
      "home-notebook.ctd - /home/user/Documents - CherryTree 1.1.2",
    ];
    const named = (path: string, titles: readonly string[]) =>
      namedInTitles(path, "/home/user", titles);

    expect(named("/home/user/Documents/home-notebook.ctd", cherry)).toBe(true);
    expect(named("/home/user/.cache/dconf/user", cherry)).toBe(false);
    expect(named("/home/user/.config/dconf/user", cherry)).toBe(false);
    expect(named("/home/user/Notes/Documents", cherry)).toBe(false);
    expect(named("/home/user/.cache/app/home-notebook.ctd", cherry)).toBe(
      false,
    );
    expect(named("/home/user/src/Makefile", ["Makefile - Editor"])).toBe(true);
    expect(named("/home/user/src/Makefile", ["~/src/Makefile - Editor"])).toBe(
      true,
    );
    expect(named("/home/user/Makefile", ["/srv/Makefile - Editor"])).toBe(
      false,
    );
    expect(
      named("/home/user/Documents/plan.md", ["/home/user/Documents/plan.md"]),
    ).toBe(true);
  });

  it("matches the selected symlink spelling when the window names it", () => {
    const physical = "/home/ada/Music/blob.mscz";
    const selected = "/home/ada/.scores/current.mscz";
    const facts = desktopRoleFacts({
      selectedRoots: [physical],
      selections: [{ path: selected, physical }],
      titles: ["current.mscz - MuseScore"],
    });
    const reasons = stateReasons(facts, physical, [], false);
    expect(reasons).toContain("named_in_window_title");
    expect(stateRole(reasons, ".scores/current.mscz")).toBe("document");
  });

  it("marks the desktop Trash, where a file the user deleted keeps its name", () => {
    const facts = desktopRoleFacts({
      titles: ["poster.svg - Inkscape"],
    });
    const reasons = (path: string) => stateReasons(facts, path, [], false);

    expect(reasons("/home/ada/.local/share/Trash/files/poster.svg")).toEqual([
      "named_in_window_title",
      "desktop_trash",
    ]);
    expect(
      reasons("/home/ada/.local/share/Trash/info/poster.svg.trashinfo"),
    ).toEqual(["desktop_trash"]);
    expect(reasons("/home/ada/.local/share/Trashcan/poster.svg")).toEqual([
      "named_in_window_title",
    ]);
  });
});

describe("stateReasons for state directories", () => {
  it("counts a folder beside a state directory whose name differs only in letter case, as GIMP's ~/.config/GIMP does", () => {
    const facts = desktopRoleFacts({
      stateDirectories: ["/data/ada/.config/gimp"],
      stateTails: [".config/gimp"],
    });
    const reasons = (path: string) => stateReasons(facts, path, [], false);

    expect(reasons("/data/ada/.config/GIMP/2.10/sessionrc")).toEqual([
      "state_directory",
    ]);
    expect(reasons("/home/ada/.config/GIMP/2.10/sessionrc")).toEqual([
      "state_directory",
    ]);
    expect(reasons("/home/ada/.config/gimp")).toEqual(["state_directory"]);
    expect(reasons("/home/ada/.config/GIMPshop/sessionrc")).toEqual([]);
    expect(reasons("/home/ada/.config/other/GIMP/sessionrc")).toEqual([]);
    expect(reasons("/home/ada/.Config/gimp/sessionrc")).toEqual([]);
  });
});

describe("sqliteSidecarRoots", () => {
  it("names the write-ahead log and journal of a selected database, and not a log selected on its own", () => {
    const database = "/home/ada/Documents/books.db";
    const wal = `${database}-wal`;
    const journal = `${database}-journal`;
    const sidecars = (roots: string[]) =>
      roleFacts(
        captureOf("/home/ada", { content_roots: roots, selected_paths: [] }),
      ).sqliteSidecars;
    expect(sidecars([database, wal, journal])).toEqual(new Set([wal, journal]));
    expect(sidecars([wal])).toEqual(new Set());
  });

  it("keeps a separately selected journal-named document alongside automatic sidecars", () => {
    const home = "/home/ada";
    const report = `${home}/Documents/report`;
    const journal = `${report}-journal`;
    const database = `${home}/Documents/books.db`;
    const facts = roleFacts(
      captureOf(home, {
        content_roots: [report, journal, database, `${database}-journal`],
        selected_paths: [report, journal, database].map((path) => ({
          path,
          physical: path,
          kind: "file",
        })),
      }),
    );
    expect(facts.sqliteSidecars).toEqual(new Set([`${database}-journal`]));
    expect(facts.selectedRoots).toContain(journal);
    expect(
      stateRole(
        stateReasons(facts, journal, [], false),
        "Documents/report-journal",
      ),
    ).toBe("document");
  });

  it("keeps a selected folder whose name ends in -journal", () => {
    const home = "/home/ada";
    const report = `${home}/Projects/report`;
    const journal = `${home}/Projects/report-journal`;
    const database = `${home}/Documents/books.db`;
    const facts = roleFacts(
      captureOf(home, {
        content_roots: [report, journal, database, `${database}-journal`],
        selected_paths: [
          { path: report, physical: report, kind: "directory" },
          { path: journal, physical: journal, kind: "directory" },
          { path: database, physical: database, kind: "file" },
        ],
      }),
    );

    expect(facts.sqliteSidecars).toEqual(new Set([`${database}-journal`]));
    expect(facts.selectedRoots).toEqual(
      expect.arrayContaining([report, journal, database]),
    );
    expect(facts.selectedRoots).not.toContain(`${database}-journal`);
    expect(stateReasons(facts, `${journal}/notes.txt`, [], false)).toContain(
      "selected_path",
    );
  });
});

describe("isApplicationDconfGroup", () => {
  it("matches a whole path segment, not a substring", () => {
    const names = new Set(["mousepad"]);
    expect(isApplicationDconfGroup("org/xfce/mousepad/state", names)).toBe(
      true,
    );
    expect(
      isApplicationDconfGroup("org/gtk/settings/file-chooser", names),
    ).toBe(false);
    expect(isApplicationDconfGroup("org/mousepadx", names)).toBe(false);
  });
});

describe("stateReasons for a state directory the app names with its version", () => {
  it("counts TreeLine's ~/.treeline-3.1 beside ~/.treeline, and a numbered folder alike, never another app's longer name", () => {
    const facts = desktopRoleFacts({
      stateDirectories: ["/home/ada/.treeline"],
      stateTails: [".treeline"],
    });
    const reasons = (path: string) => stateReasons(facts, path, [], false);

    expect(reasons("/home/ada/.treeline-3.1/settings.ini")).toEqual([
      "state_directory",
    ]);
    expect(reasons("/home/ada/.treeline3/settings.ini")).toEqual([
      "state_directory",
    ]);
    expect(reasons("/home/ada/.treelines/settings.ini")).toEqual([]);
    expect(reasons("/home/ada/.treeline-beta/settings.ini")).toEqual([]);
  });
});
