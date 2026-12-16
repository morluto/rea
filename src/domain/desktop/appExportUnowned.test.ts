import { describe, expect, it, vi } from "vitest";

import {
  heldOpenLimitation,
  isLockFile,
  leftOutFiles,
  unretainedOpenedDirectories,
  runtimeSeeds,
  unownedChangedFolders,
  unownedFoldersLimitation,
  unretainedOpenedLimitation,
  unreadDconfLimitation,
} from "./appExportUnowned.js";
import { stateFilesByHomePath } from "./appExport.js";
import type { DesktopStatePath } from "./desktopState.js";

const version = (index: number) => ({
  checkpoint_index: index,
  checkpoint: index === 0 ? "baseline" : "end",
  present: true,
  sha256: null,
  format: null,
  view: null,
  view_error: null,
});

/** A state file with its role, changed during the capture unless `unchanged`. */
const file = (
  role: DesktopStatePath["role"],
  unchanged = false,
): DesktopStatePath => ({
  path: "/home/ada/x",
  home_path: "x",
  role,
  reasons: [],
  format: null,
  versions: unchanged ? [version(0)] : [version(0), version(1)],
  changes: unchanged
    ? []
    : [
        {
          from_index: 0,
          to_index: 1,
          from: "baseline",
          to: "end",
          kind: "content",
          added: [],
          removed: [],
          changed: [],
          added_count: 0,
          removed_count: 0,
          changed_count: 0,
          complete: true,
        },
      ],
});

it("reports the distinct recovery for each unread dconf seed", () => {
  const path = ".config/dconf/user";
  const retained = {
    ...version(1),
    format: "dconf",
    sha256: "a".repeat(64),
    view_error: "selected reader exited",
    view_failure: {
      kind: "exited",
      code: null,
      exit_code: 17,
      command: "fixture-dconf",
      stderr: "selected reader exited",
    },
  } as const;
  const baseline: DesktopStatePath["versions"][number] = {
    ...version(0),
    format: "dconf",
    sha256: "b".repeat(64),
    view: { groups: {}, other_groups: [] },
  };
  for (const [snapshot, recovery] of [
    [
      retained,
      "Review the reported dconf read failure before exporting again.",
    ],
    [
      { ...version(1), view_error: "content not retained" },
      "Capture again with the changed dconf database retained.",
    ],
    [
      {
        ...retained,
        view_error: "no reader selected",
        view_failure: {
          ...retained.view_failure,
          kind: "not-installed",
          code: "ENOENT",
          exit_code: null,
          stderr: null,
        },
      },
      "Export again where dconf-cli is installed, or with REA_DCONF_COMMAND naming dconf.",
    ],
    [
      {
        ...retained,
        view_error: "cannot open the saved database descriptor",
        view_failure: {
          ...retained.view_failure,
          kind: "descriptor-unavailable",
          exit_code: null,
          stderr: null,
        },
      },
      "Export on Linux with readable /proc file descriptors to recover these settings.",
    ],
  ] as const) {
    const database: DesktopStatePath = {
      ...file("shared_desktop"),
      format: "dconf",
      versions: [baseline, snapshot],
    };
    const { dconf } = stateFilesByHomePath([database], () => path);
    expect(unreadDconfLimitation(dconf, 0)).toBeUndefined();
    const limitation = unreadDconfLimitation(dconf, 1);
    expect(limitation).toContain(snapshot.view_error);
    expect(limitation?.split("are not seeded. ")[1]).toBe(recovery);
  }
});

describe("unownedChangedFolders", () => {
  it("collapses changed files outside the owned paths to their top state folder, leaving out desktop and unchanged files", () => {
    const files = new Map([
      [".config/MuseScore/MuseScore3.ini", file("unrelated")],
      [".config/MuseScore/plugins/a.qml", file("unrelated")],
      [".local/share/MuseScore/MuseScore3/session", file("unrelated")],
      [".musescore/cache/x", file("unrelated")],
      [".config/mimeapps.list", file("unrelated")],
      ["Music/Scores/sketch.mscz", file("unrelated")],
      ["notes.txt", file("unrelated")],
      // The owned folder's parent holds it, so this file is named alone.
      ["Documents/MuseScore3/stray.txt", file("unrelated")],
      ["Documents/MuseScore3/Scores/song.mscz", file("document")],
      [".cache/fontconfig/cache-1", file("shared_desktop")],
      [".config/other/unchanged.ini", file("unrelated", true)],
    ]);

    expect(
      unownedChangedFolders(files, ["Documents/MuseScore3/Scores"]),
    ).toEqual([
      ".config/MuseScore",
      ".config/mimeapps.list",
      ".local/share/MuseScore",
      ".musescore",
      "Documents/MuseScore3/stray.txt",
      "Music/Scores",
      "notes.txt",
    ]);
  });

  it("names eight files or folders in its limitation and counts the rest", () => {
    // A file directly in a shared folder, such as ~/.config/QtProject.conf, is named as itself.
    const folders = Array.from({ length: 10 }, (_, n) => `.config/app${n}`);

    const limitation = unownedFoldersLimitation(folders) ?? "";

    expect(limitation).toContain("10 file(s) or folder(s)");
    expect(limitation).toContain("~/.config/app7,");
    expect(limitation).not.toContain("~/.config/app8");
    expect(limitation).toContain("2 more");
    expect(unownedFoldersLimitation([])).toBeUndefined();
  });

  it("collapses tens of thousands of separate folders with work that grows with their number, not its square", () => {
    const count = 20_000;
    const files = new Map<string, DesktopStatePath>();
    for (let n = 0; n < count; n += 1)
      files.set(`Projects/p${String(n)}/notes.txt`, file("unrelated"));
    // One folder nested in another collapses into it; one beside it whose name it starts does not.
    files.set("Projects/p1/sub/deep.txt", file("unrelated"));
    files.set("Projects/p1-old/notes.txt", file("unrelated"));
    files.set("Owned/a.txt", file("document"));

    // A path is compared with the folders it lies in, by lookup or prefix:
    // a few comparisons per path and folder level. Comparing each folder with
    // every other makes count^2 of them; the spies stop such a walk at the
    // bound instead of letting it run on.
    const allowed = 24 * files.size;
    let comparisons = 0;
    const counted = (original: (...args: never[]) => unknown) =>
      function (this: unknown, ...args: never[]) {
        if (++comparisons > allowed)
          throw new Error("folders compared pairwise");
        return original.apply(this, args);
      } as never;
    const { has } = Set.prototype;
    const { startsWith } = String.prototype;
    const spies = [
      vi.spyOn(Set.prototype, "has").mockImplementation(counted(has)),
      vi
        .spyOn(String.prototype, "startsWith")
        .mockImplementation(counted(startsWith)),
    ];
    let folders: readonly string[];
    try {
      folders = unownedChangedFolders(files, ["Owned/b"]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(comparisons).toBeLessThanOrEqual(allowed);
    expect(folders).toHaveLength(count + 2);
    expect(folders).toEqual(
      expect.arrayContaining(["Projects/p1", "Projects/p1-old", "Owned/a.txt"]),
    );
    expect(folders).not.toContain("Projects/p1/sub");
  });
});

describe("isLockFile", () => {
  it("knows profile and document locks anywhere, and a *.lock or *.lck file only directly in the app's state directory", () => {
    const stateDirectories = [".config/app", ".local/share/app"];
    const locks = [
      ".config/libreoffice/4/.lock",
      "Documents/.~lock.q1-sales.ods#",
      ".config/osmo/lockfile",
      ".config/app/SingletonLock",
      ".mozilla/firefox/ab12.default/.parentlock",
      ".mozilla/firefox/ab12.default/parent.lock",
      ".config/app/db.lock",
      ".local/share/app/prefs.lck",
      // wxWidgets' single-instance lock in the home, and Lucene's index lock, as Poedit holds them.
      "poedit.lock",
      "app.LCK",
      ".local/share/poedit/TranslationMemory/write.lock",
    ];
    const others = [
      "Projects/tool/Cargo.lock",
      "Projects/web/yarn.lock",
      // A folder whose name starts with a dot does not make a project's lock file an app's.
      "Projects/.repo/Cargo.lock",
      ".dotfiles/web/yarn.lock",
      ".cargo/registry/Cargo.lock",
      "Documents/.notes.lock",
      ".config/app/plugins/db.lock",
      ".config/other/db.lock",
      "Documents/locksmith.txt",
      "Documents/~lock.ods",
      ".config/app/lock.json",
    ];
    const isLock = (file: string) => isLockFile(file, stateDirectories);

    expect(locks.filter(isLock)).toEqual(locks);
    expect(others.filter(isLock)).toEqual([]);
  });

  it("knows a <file>.lck, .<file>.lock or <file>.<ext>.lock beside a file the capture recorded, as GnuCash's, Grisbi's and VYM's, but not a lone one or a project's", () => {
    const recorded = new Set([
      "Documents/household.gnucash",
      "Documents/household.gnucash.LCK",
      "Documents/household.gsb",
      "Documents/plan.vym",
      "Documents/notes.lck",
      "Documents/.notes.lock",
      "Projects/app/Gemfile",
      "Projects/app/Cargo.toml",
    ]);
    const isLock = (file: string) => isLockFile(file, [], recorded);

    expect(
      [
        "Documents/household.gnucash.LCK",
        "Documents/household.gnucash.lck",
        // Grisbi's hidden lock beside its file.
        "Documents/.household.gsb.lock",
        "Documents/.household.gsb.lck",
        // VYM's lock beside the map it has open.
        "Documents/plan.vym.lock",
        "Documents/household.gsb.lock",
      ].filter(isLock),
    ).toHaveLength(6);
    expect(
      [
        "Documents/notes.lck",
        "Documents/.notes.lock",
        "Documents/notes.txt.lock",
        // A project's lock files pin dependencies, beside a file without an extension or of another name.
        "Projects/app/Gemfile.lock",
        "Projects/app/Cargo.lock",
      ].filter(isLock),
    ).toEqual([]);
    // The file it locks lies in its own folder.
    expect(
      isLockFile(
        "Backups/household.gnucash.LCK",
        [],
        new Set(["Documents/household.gnucash"]),
      ),
    ).toBe(false);
  });

  it("leaves a lock beside its file out of a selected folder, and keeps a lone lock and one named itself", () => {
    const files = new Map([
      ["Documents/household.gsb", file("document")],
      ["Documents/.household.gsb.lock", file("application_state")],
      ["Documents/.notes.lock", file("application_state")],
    ]);
    const underFolder = leftOutFiles(files, [], ["Documents"]);

    expect(underFolder("Documents/.household.gsb.lock")).toBe(true);
    expect(underFolder("Documents/.notes.lock")).toBe(false);
    const homeFiles = new Map([
      ["Cargo.lock", file("document")],
      ["poedit.lock", file("application_state")],
    ]);
    const home = leftOutFiles(homeFiles, [], []);
    expect(home("Cargo.lock")).toBe(false);
    expect(home("poedit.lock")).toBe(true);
    expect(underFolder("Documents/household.gsb")).toBe(false);
    expect(
      leftOutFiles(
        files,
        [],
        ["Documents/.household.gsb.lock"],
      )("Documents/.household.gsb.lock"),
    ).toBe(false);
  });

  it("knows a *.lock file directly in a state directory nested in another", () => {
    // A custom XDG_STATE_HOME can put one app's state folder inside another's.
    const stateDirectories = [".config/app", ".config/app/state/app"];

    expect(isLockFile(".config/app/state/app/db.lock", stateDirectories)).toBe(
      true,
    );
    expect(isLockFile(".config/app/state/db.lock", stateDirectories)).toBe(
      false,
    );
  });
});

describe("the limitations on folders the app held files open in", () => {
  it("leaves out the folder of a lock the app held open, as Poedit's ~/poedit.lock, and folders under the content roots", () => {
    const home = "/home/user";

    expect(
      unretainedOpenedDirectories(
        [
          `${home}/poedit.lock`,
          `${home}/.local/share/poedit/TranslationMemory/write.lock`,
          `${home}/.config/poedit/state.ini`,
          `${home}/Documents/fr.po`,
          `${home}/Documents/fr.po`,
          "/usr/lib/python3.12/argparse.py",
        ],
        {
          home,
          contentRoots: [`${home}/.config/poedit`],
          stateDirectories: [],
        },
      ),
    ).toEqual([`${home}/Documents`, "/usr/lib/python3.12"]);
  });

  it("names the folders, under the home from it, in the capture's", () => {
    expect(
      unretainedOpenedLimitation(
        ["/home/user/Documents", "/home/user", "/media/usb"],
        "/home/user",
      ),
    ).toContain("held files open in ~/Documents, ~, /media/usb, whose");
    expect(unretainedOpenedLimitation([], "/home/user")).toBeUndefined();
  });

  it("names the seed files there in the export's, and says when there are none", () => {
    const home = "/home/user";
    const seeded = heldOpenLimitation([`${home}/Documents`], home, [
      {
        seed: ".config/libreoffice/4/user/registrymodifications.xcu",
        source: `${home}/.config/libreoffice/4/user/registrymodifications.xcu`,
      },
      {
        seed: "Documents/q1-sales.ods",
        source: `${home}/Documents/q1-sales.ods`,
      },
    ]);
    const none = heldOpenLimitation([`${home}/Documents`], home, [
      {
        seed: ".config/libreoffice/4/user/registrymodifications.xcu",
        source: `${home}/.config/libreoffice/4/user/registrymodifications.xcu`,
      },
    ]);

    expect(seeded).toContain("held files open in ~/Documents,");
    expect(seeded).toContain(
      "the seed holds ~/Documents/q1-sales.ods from there",
    );
    expect(seeded).not.toContain("registrymodifications");
    expect(none).toContain("the seed holds none from there");
    expect(
      heldOpenLimitation([`${home}/data`], home, [
        { seed: "Documents/note.txt", source: `${home}/data/note.txt` },
      ]),
    ).toContain("the seed holds ~/Documents/note.txt from there");
    expect(heldOpenLimitation([], home, [])).toBeUndefined();
  });
});

describe("runtimeSeeds", () => {
  it("counts a whole QtWebEngine profile, and Chromium's visited links, notifications and preferences, as browser storage", () => {
    const qt = ".local/share/ghostwriter/QtWebEngine";

    expect(
      runtimeSeeds([
        `${qt}/Default/Platform Notifications/000003.log`,
        `${qt}/Default/Visited Links`,
        `${qt}/Default/user_prefs.json`,
        `${qt}/Default/GPUCache/data_0`,
        ".config/Notes/Visited Links",
        ".config/Notes/Platform Notifications/LOG",
        ".config/Notes/user_prefs.json",
        ".config/ghostwriter/ghostwriter.conf",
      ]),
    ).toEqual([
      {
        kind: "web_storage",
        paths: [
          ".config/Notes/Platform Notifications",
          ".config/Notes/Visited Links",
          ".config/Notes/user_prefs.json",
          qt,
        ],
      },
    ]);
  });

  it("finds WebKit and Chromium storage and caches, each by the folder that holds it, and nothing else", () => {
    expect(
      runtimeSeeds([
        ".local/share/osmo/hsts-storage.sqlite",
        ".local/share/osmo/mediakeys/v1/salt",
        ".local/share/osmo/storage/HbE7/HbE7/origin",
        ".local/share/osmo/storage/salt",
        ".config/app/Local Storage/leveldb/000003.log",
        ".config/app/Cookies",
        ".config/app/Code Cache/js/index",
        ".config/app/Cache/Cache_Data/data_0",
        ".config/app/settings.json",
        ".local/share/notes/storage/notes.json",
        "Documents/locksmith.txt",
      ]),
    ).toEqual([
      {
        kind: "web_storage",
        paths: [
          ".config/app/Cookies",
          ".config/app/Local Storage",
          ".local/share/osmo/hsts-storage.sqlite",
          ".local/share/osmo/mediakeys",
          ".local/share/osmo/storage",
        ],
      },
      {
        kind: "cache",
        paths: [".config/app/Cache", ".config/app/Code Cache"],
      },
    ]);
  });
});

it.each([
  [
    "Documents/quarter\nreport.gnucash",
    "Documents/quarter\nreport.gnucash.LCK",
  ],
  ["Documents/quarter\nreport.gsb", "Documents/.quarter\nreport.gsb.lock"],
  ["Documents/quarter\nreport.vym", "Documents/quarter\nreport.vym.lock"],
])("identifies a sibling document lock for %j", (document, lock) => {
  expect(isLockFile(lock, [], new Set([document]))).toBe(true);
  expect(isLockFile(lock, [], new Set())).toBe(false);
});

it("recognizes a LibreOffice lock whose document name contains a line break", () => {
  expect(isLockFile("Documents/.~lock.quarter\nreport.ods#", [])).toBe(true);
});

it("matches opened roots at exact slash boundaries and preserves trailing slash semantics", () => {
  const dirs = Array.from({ length: 256 }, (_, i) => "/data/" + i + "/");
  let reads = 0;
  const countedRoots = new Proxy(dirs, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const files = dirs.map((source) => ({
    source: source + "file",
    seed: "match",
  }));
  const note = heldOpenLimitation(countedRoots, "/home", [
    { source: "/data/1", seed: "bare" },
    { source: "/data/1-other/x", seed: "near" },
    ...files,
  ]);
  const seedReads = reads;
  reads = 0;
  expect(note).toContain("match");
  expect(note).not.toContain("bare");
  expect(note).not.toContain("near");
  expect(
    unretainedOpenedDirectories(
      [
        ...dirs.map((directory) => directory + "sub/file"),
        "/data/1/x",
        "/data/1/sub/x",
        "/data/1-other/x",
      ],
      { home: "/home", contentRoots: countedRoots, stateDirectories: [] },
    ),
  ).toEqual(["/data/1", "/data/1-other"]);
  expect.soft(seedReads, "seed root reads").toBeLessThan(8 * dirs.length);
  expect.soft(reads, "coverage root reads").toBeLessThan(8 * dirs.length);
  expect(
    heldOpenLimitation(["/"], "/home", [
      { source: "/etc/name", seed: "exact" },
    ]),
  ).toContain("exact");
});
