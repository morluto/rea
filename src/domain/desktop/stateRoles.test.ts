import { describe, expect, it, vi } from "vitest";

import type { DesktopApplicationCapture } from "./desktopCapture.js";
import {
  isApplicationDconfGroup,
  titleMatcher,
  roleFacts,
  selectedHomePath,
  stateReasons,
  stateRole,
  type DesktopRoleFacts,
} from "./stateRoles.js";

const desktopRoleFacts = ({
  titles = [],
  ...overrides
}: Partial<DesktopRoleFacts> & {
  titles?: readonly string[];
}): DesktopRoleFacts => ({
  home: "/home/ada",
  stateDirectories: [],
  stateTails: [],
  selectedRoots: [],
  selections: [],
  namedInTitle: titleMatcher("/home/ada", titles, overrides.selections ?? []),
  openedFiles: new Set(),
  ...overrides,
});

describe("stateRole", () => {
  it("ranks application evidence above documents and shared desktop files", () => {
    expect(stateRole(["state_directory"])).toBe("application_state");
    expect(stateRole(["dconf_application_keys", "desktop_service"])).toBe(
      "application_state",
    );
    expect(stateRole(["state_directory", "desktop_service"])).toBe(
      "shared_desktop",
    );
    expect(stateRole(["named_in_window_title"])).toBe("document");
    expect(stateRole(["desktop_service"])).toBe("shared_desktop");
    expect(stateRole([])).toBe("unrelated");
  });

  it("treats a file the application holds open as a document when a title or the caller names it", () => {
    expect(stateRole(["opened_by_application", "named_in_window_title"])).toBe(
      "document",
    );
    expect(stateRole(["opened_by_application", "selected_path"])).toBe(
      "document",
    );
    expect(stateRole(["opened_by_application"])).toBe("application_state");
    expect(stateRole(["opened_by_application", "desktop_service"])).toBe(
      "shared_desktop",
    );
  });

  it("makes a selected file a document, or the application's state under a hidden folder of the home", () => {
    expect(
      stateRole(["selected_path"], "Documents/Scores/Morning_Song.mscz"),
    ).toBe("document");
    expect(
      stateRole(["selected_path"], ".config/MuseScore/MuseScore3.ini"),
    ).toBe("application_state");
    expect(stateRole(["selected_path"], ".museScorerc")).toBe(
      "application_state",
    );
    expect(stateRole(["selected_path"], null)).toBe("document");
    expect(
      stateRole(
        ["selected_path", "named_in_window_title"],
        ".local/share/app/notes.txt",
      ),
    ).toBe("document");
  });

  it("keeps a lock the app holds under a selected folder from being a document, unless a title names it", () => {
    expect(stateRole(["selected_path"], "Documents/.~lock.today.txt#")).toBe(
      "application_state",
    );
    expect(stateRole(["selected_path"], "Documents/lockfile")).toBe(
      "application_state",
    );
    expect(stateRole(["selected_path"], "Documents/.household.gsb.lock")).toBe(
      "document",
    );
    expect(stateRole(["selected_path"], "Documents/plan.vym.lock")).toBe(
      "document",
    );
    expect(
      stateRole(["selected_path"], "Documents/household.gnucash.LCK"),
    ).toBe("document");
    expect(stateRole(["selected_path"], "Documents/notes.lck")).toBe(
      "document",
    );
    expect(
      stateRole(
        ["selected_path", "named_in_window_title"],
        "Documents/.~lock.today.txt#",
      ),
    ).toBe("document");
  });

  it("keeps a file in the desktop Trash shared, whatever else names it", () => {
    expect(
      stateRole([
        "opened_by_application",
        "named_in_window_title",
        "selected_path",
        "desktop_trash",
      ]),
    ).toBe("shared_desktop");
  });
});

describe("roleFacts", () => {
  it("keeps a log the caller selected even when that path is also a state directory", () => {
    const home = "/home/ada";
    const log = `${home}/.notes.log`;
    const facts = roleFacts({
      host: { home },
      application: { state_directories: [{ path: log }] },
      state: {
        content_roots: [log],
        state_directories: [log],
        selected_paths: [{ path: log, physical: log }],
      },
      session: { windows: [], opened_files: [] },
    } as unknown as DesktopApplicationCapture);

    expect(facts.selectedRoots).toEqual([log]);
  });
});

describe("titleMatcher with many titles and changes", () => {
  const expectBoundedMisses = (
    named: (path: string) => boolean,
    paths: readonly string[],
    titleCount: number,
  ) => {
    const includes = vi.spyOn(String.prototype, "includes");
    let found: boolean;
    let scans: number;
    try {
      found = paths.some(named);
      scans = includes.mock.calls.length;
    } finally {
      includes.mockRestore();
    }

    expect(found).toBe(false);
    expect(scans).toBeLessThan((paths.length * titleCount) / 2);
  };

  it("avoids scanning every window title for each unrelated save", () => {
    const titles = Array.from(
      { length: 64 },
      (_, i) => `~/Photos/Photo (${i}).jpg - Viewer`,
    );
    const named = titleMatcher("/home/ada", titles, []);
    const paths = Array.from({ length: titles.length }, (_, i) => [
      `/home/ada/build/${i}.js`,
      `/home/ada/Photos/Photo (${i + titles.length}).jpg`,
      `/home/ada/Archive/Photo (${i}).jpg`,
    ]).flat();
    expectBoundedMisses(named, paths, titles.length);
    expect(named("/home/ada/Photos/Photo (63).jpg")).toBe(true);
  });

  it("narrows saved and modified titles for the same numbered photos", () => {
    const titles = Array.from({ length: 64 }, (_, i) => [
      `~/Photos/Photo (${i}).jpg - Editor`,
      `*~/Photos/Photo (${i}).jpg - Editor`,
    ]).flat();
    titles.push(
      "~/Other/Photo (0).jpg - Editor",
      "~/Other/Photo (64).jpg - Editor",
      "~/Photos/Photo (64).jpg - Editor",
    );
    const named = titleMatcher("/home/ada", titles, [
      { path: "/home/ada/Photos", physical: "/home/ada/work" },
    ]);
    const paths = Array.from(
      { length: 128 },
      (_, i) => `/home/ada/Archive/${i}/Photo (${i % 64}).jpg`,
    );
    expectBoundedMisses(named, paths, titles.length);
    expect(named("/home/ada/work/Photo (64).jpg")).toBe(true);
    expect(named("/home/ada/Other/Photo (0).jpg")).toBe(true);
    expect(named("/home/ada/Archive/Photo (64).jpg")).toBe(false);
  });

  it.each(["index.ts", "Meeting Notes.md", "Q1 Plan.md"])(
    "narrows repeated %s by folder without losing bare names",
    (name) => {
      const titles = [
        ...Array.from(
          { length: 64 },
          (_, i) => `~/project/pkg-${i}/${name} - Editor`,
        ),
        `/opt/pkg-0/${name} - Editor`,
        "index.ts/subdir vs ~/one/README.md",
        "~/two/README.md vs README.md",
        "~/one/x - Editor",
        "x - Editor",
      ];
      const named = titleMatcher("/home/ada", titles, [
        { path: "/home/ada/project", physical: "/home/ada/work" },
      ]);
      const paths = Array.from(
        { length: 128 },
        (_, i) => `/home/ada/build/pkg-${i}/${name}`,
      );
      expectBoundedMisses(named, paths, titles.length);
      expect(named(`/home/ada/work/pkg-63/${name}`)).toBe(true);
      expect(named(`/home/ada/work/pkg-64/${name}`)).toBe(false);
      expect(named(`/opt/pkg-0/${name}`)).toBe(true);
      expect(named("/other/README.md")).toBe(true);
      expect(named("/home/ada/.cache/README.md")).toBe(false);
      expect(named("/other/x")).toBe(false);
    },
  );

  it("keeps exact path and filename boundaries across a long title history", () => {
    const physical = "/home/ada/work";
    const titles = Array.from(
      { length: 64 },
      (_, i) => `~/project/${i}.ts - Editor`,
    );
    const named = titleMatcher(
      "/home/ada",
      [
        ...titles,
        "~/project/x - Editor",
        "新建 1.txt - Editor",
        "新建 2.txt - Editor",
        "~/project/新建 3.txt - Editor",
        "(draft) Notes.md - Editor",
        "~/project/draft - Editor",
        "~/other/draft - Editor",
        "𐐀e\u0301.md - Editor",
        "notes.txt.bak - Editor",
        "~/other/readme.md - Editor",
        "~/other/Shared Report.pdf - Viewer",
        "~/project/Shared Report.pdf - Viewer",
        "+++ - Editor",
      ],
      [{ path: "/home/ada/project", physical }],
    );

    for (const [i] of titles.entries()) {
      expect(named(`${physical}/${i}.ts`)).toBe(true);
      expect(named(`/home/ada/elsewhere/${i}.ts`)).toBe(false);
    }
    expect(named(`${physical}/x`)).toBe(true);
    expect(named("/other/新建 1.txt")).toBe(true);
    expect(named("/other/(draft) Notes.md")).toBe(true);
    expect(named("/other/新建 3.txt")).toBe(false);
    expect(named(`${physical}/𐐀e\u0301.md`)).toBe(true);
    expect(named(`${physical}/e\u0301.md`)).toBe(false);
    expect(named(`${physical}/notes.txt`)).toBe(false);
    expect(named(`${physical}/readme.md`)).toBe(false);
    expect(named(`${physical}/Shared Report.pdf`)).toBe(true);
    expect(named("/home/ada/elsewhere/Shared Report.pdf")).toBe(false);
    expect(named(`${physical}/+++`)).toBe(true);
  });

  it("still finds a later title when earlier titles exhaust the index", () => {
    const titles = Array.from({ length: 64 }, (_, i) =>
      Array.from({ length: 300 }, (_, j) => `${i}-${j}`).join(" "),
    );
    const named = titleMatcher(
      "/home/ada",
      [...titles, "last.md - Editor"],
      [],
    );
    for (let i = 0; i < 64; i += 1)
      expect(named(`/home/ada/unrelated-${i}`)).toBe(false);
    expect(named("/home/ada/last.md")).toBe(true);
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
      titleMatcher("/home/user", titles, [])(path);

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

  it.each(["/home/ada/project", "~/project"])(
    "does not attribute %s/index.ts to a different open file of the same name",
    (folder) => {
      const other = "/home/ada/archive/index.ts";
      const facts = desktopRoleFacts({
        titles: [`${folder}/index.ts - Editor`],
        openedFiles: new Set([other]),
      });
      expect(facts.namedInTitle("/home/ada/project/index.ts")).toBe(true);
      const reasons = stateReasons(facts, other, [], false);
      expect(reasons).toEqual(["opened_by_application"]);
      expect(stateRole(reasons)).toBe("application_state");
    },
  );

  it("still matches a standalone name after another path with that name", () => {
    const named = titleMatcher("/home/ada", ["/tmp/index.ts vs index.ts"], []);
    expect(named("/home/ada/project/index.ts")).toBe(true);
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

  it("keeps one separator for a save under a selected link ending in a slash", () => {
    const physical = "/home/ada/work/versions";
    const facts = desktopRoleFacts({
      selections: [{ path: "/home/ada/project/", physical }],
      titles: ["~/project/sub/Makefile - Editor"],
    });
    const file = `${physical}/sub/Makefile`;
    expect(selectedHomePath(facts, file)).toBe("project/sub/Makefile");
    expect(facts.namedInTitle(file)).toBe(true);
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
      roleFacts({
        host: { home: "/home/ada" },
        application: { state_directories: [] },
        state: { content_roots: roots, selected_paths: [] },
        session: { windows: [], opened_files: [] },
      } as unknown as DesktopApplicationCapture).sqliteSidecars;
    expect(sidecars([database, wal, journal])).toEqual(new Set([wal, journal]));
    expect(sidecars([wal])).toEqual(new Set());
  });

  it("keeps a separately selected journal-named document alongside automatic sidecars", () => {
    const home = "/home/ada";
    const report = `${home}/Documents/report`;
    const journal = `${report}-journal`;
    const database = `${home}/Documents/books.db`;
    const facts = roleFacts({
      host: { home },
      application: { state_directories: [] },
      state: {
        content_roots: [report, journal, database, `${database}-journal`],
        selected_paths: [report, journal, database].map((path) => ({
          path,
          physical: path,
          kind: "file",
        })),
      },
      session: { windows: [], opened_files: [] },
    } as unknown as DesktopApplicationCapture);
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
    const facts = roleFacts({
      host: { home },
      application: { state_directories: [] },
      state: {
        content_roots: [report, journal, database, `${database}-journal`],
        selected_paths: [
          { path: report, physical: report, kind: "directory" },
          { path: journal, physical: journal, kind: "directory" },
          { path: database, physical: database, kind: "file" },
        ],
      },
      session: { windows: [], opened_files: [] },
    } as unknown as DesktopApplicationCapture);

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
