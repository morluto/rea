import { unknownTarget } from "../../domain/targetIdentity.js";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import type { DesktopApplicationCapture } from "../../domain/desktop/desktopCapture.js";
import { createEvidence } from "../../domain/evidence.js";
import { runDesktopTaskReader } from "../../desktop/DesktopCaptureProvider.js";
import type { DesktopExportReaders } from "./DesktopApplicationExport.js";
import {
  DESKTOP_OPERATION,
  DESKTOP_PROVIDER,
} from "./DesktopCaptureRefusals.js";
import { SQLITE_HEADER } from "../../domain/sqliteFormat.js";

export { change, checkpoint, retained };

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** A synthetic capture of a notes app: a settings key file, a document and a SQLite database. */
export const HOME = "/home/ada";
/** A retained file's content: text, or bytes such as a zip archive's. */
type Content = string | Buffer;
const sha256 = (text: Content) =>
  createHash("sha256").update(text).digest("hex");
const facts = (text: Content) => ({
  type: "file" as const,
  size: text.length,
  mode: 0o644,
  mtime_ns: "1",
  sha256: sha256(text),
});
const change = (
  path: string,
  versions: { readonly before?: Content; readonly after: Content },
  marks: { readonly state?: boolean } = {},
) => ({
  path,
  kind:
    versions.before === undefined
      ? ("created" as const)
      : ("modified" as const),
  before: versions.before === undefined ? null : facts(versions.before),
  after: facts(versions.after),
  in_state_directory: marks.state === true,
  opened_by_application: false,
});
const retained = (path: string, text: Content) => ({
  path,
  sha256: sha256(text),
  size: text.length,
});
const checkpoint = (
  name: string,
  trigger: "baseline" | "request" | "exit",
  changes: ReturnType<typeof change>[],
  kept: ReturnType<typeof retained>[],
) => ({
  name,
  trigger,
  at_ms: 0,
  entries: 10,
  truncated: false,
  unreadable_directories: 0,
  unchecked_paths: 0,
  unconfirmed_changes: 0,
  changes,
  retained: kept,
});

export const SETTINGS = `${HOME}/.config/notes/settings.ini`;
export const NOTE = `${HOME}/Documents/today.txt`;
export const DATABASE = `${HOME}/.local/share/notes/notes.db`;

export const capture = (): DesktopApplicationCapture => ({
  host: { platform: "linux", architecture: "x64", display: ":0", home: HOME },
  application: {
    desktop_entry: null,
    argv: ["notes"],
    working_directory: HOME,
    executable: {
      path: "/usr/bin/notes",
      resolved_path: "/usr/bin/notes",
      electron_markers: [],
    },
    package: {
      kind: "deb",
      name: "notes",
      version: "1",
      architecture: "amd64",
      sources: [
        "http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages",
      ],
      package_lists_present: true,
    },
    state_directories: [
      { path: `${HOME}/.config/notes`, exists_at_start: true },
      { path: `${HOME}/.local/share/notes`, exists_at_start: true },
    ],
  },
  session: {
    started_at: "2026-11-04T00:00:00.000Z",
    duration_ms: 1000,
    end_reason: "stop_requested",
    launch_pid: 10,
    exit: { code: 0, signal: null },
    first_window_ms: 100,
    window_match: { class: "Notes", instance: "notes" },
    processes: [],
    windows: [
      {
        id: "0x1",
        instance: "notes",
        class: "Notes",
        titles: ["today.txt - Notes"],
        pid: 10,
        window_type: "normal",
        application: true,
        first_seen_ms: 100,
        last_seen_ms: 900,
      },
    ],
    opened_files: [],
    stderr: "",
    stderr_truncated: false,
    cleanup: { verified: true, reason: null },
  },
  state: {
    roots: [HOME],
    content_roots: [`${HOME}/.config/notes`, `${HOME}/.local/share/notes`],
    baseline_non_files: [],
    excluded: [],
    state_directories: [`${HOME}/.config/notes`, `${HOME}/.local/share/notes`],
    checkpoints: [
      checkpoint(
        "baseline",
        "baseline",
        [],
        [
          retained(SETTINGS, "[ui]\nwrap=false\n"),
          retained(DATABASE, `${SQLITE_HEADER}v1`),
        ],
      ),
      checkpoint(
        "edited",
        "request",
        [
          change(
            SETTINGS,
            { before: "[ui]\nwrap=false\n", after: "[ui]\nwrap=true\n" },
            { state: true },
          ),
          change(NOTE, { after: "milk\n" }),
          change(
            DATABASE,
            { before: `${SQLITE_HEADER}v1`, after: `${SQLITE_HEADER}v2` },
            { state: true },
          ),
        ],
        [
          retained(SETTINGS, "[ui]\nwrap=true\n"),
          retained(NOTE, "milk\n"),
          retained(DATABASE, `${SQLITE_HEADER}v2`),
        ],
      ),
    ],
    content_files: 5,
    content_bytes: 80,
    omitted_content: [],
    unretained_opened_directories: [],
  },
  limitations: [],
});

/** The note as saved before checkpoint `seed`, then as edited and saved before `end`. */
export const SAVED_NOTE = "milk\n";
export const EDITED_NOTE = "milk\neggs\n";

/**
 * The app launches, the user saves a new note and takes `seed`, edits and
 * saves it and takes `end`, then stops; the app writes its settings as it
 * exits. Write it with `EDITED_NOTE` as extra content.
 */
export const seedEndCapture = (): DesktopApplicationCapture => {
  const base = capture();
  const wrap = { before: "[ui]\nwrap=false\n", after: "[ui]\nwrap=true\n" };
  return {
    ...base,
    state: {
      ...base.state,
      checkpoints: [
        checkpoint(
          "baseline",
          "baseline",
          [],
          [retained(SETTINGS, wrap.before)],
        ),
        checkpoint(
          "seed",
          "request",
          [change(NOTE, { after: SAVED_NOTE })],
          [retained(NOTE, SAVED_NOTE)],
        ),
        checkpoint(
          "end",
          "request",
          [change(NOTE, { before: SAVED_NOTE, after: EDITED_NOTE })],
          [retained(NOTE, EDITED_NOTE)],
        ),
        { ...checkpoint("stop", "request", [], []), trigger: "stop" },
        checkpoint(
          "exit",
          "exit",
          [change(SETTINGS, wrap, { state: true })],
          [retained(SETTINGS, wrap.after)],
        ),
      ],
    },
  };
};

/** The note once bread is added after the eggs, and with the eggs then misspelled. */
export const BREAD_NOTE = "milk\neggs\nbread\n";
export const NEAR_EGGS_NOTE = "milk\negs\nbread\n";

/**
 * Two tasks in one capture: eggs added by `end`, bread on top by
 * `end-add-bread`, then the eggs misspelled by checkpoint `near`, before the
 * stop. Write it with `EDITED_NOTE`, `BREAD_NOTE` and `NEAR_EGGS_NOTE` as extra content.
 */
export const severalEndsCapture = (near: string): DesktopApplicationCapture => {
  const base = seedEndCapture();
  const { checkpoints } = base.state;
  return {
    ...base,
    state: {
      ...base.state,
      checkpoints: [
        ...checkpoints.slice(0, 3),
        checkpoint(
          "end-add-bread",
          "request",
          [change(NOTE, { before: EDITED_NOTE, after: BREAD_NOTE })],
          [retained(NOTE, BREAD_NOTE)],
        ),
        checkpoint(
          near,
          "request",
          [change(NOTE, { before: BREAD_NOTE, after: NEAR_EGGS_NOTE })],
          [retained(NOTE, NEAR_EGGS_NOTE)],
        ),
        ...checkpoints.slice(3),
      ],
    },
  };
};

export const writeCaptureFolder = async (
  result: DesktopApplicationCapture,
  operation = DESKTOP_OPERATION,
  extraContent: readonly Content[] = [],
) => {
  const folder = await createTestTempDirectory("desktop-state-");
  await mkdir(join(folder, "content"));
  for (const text of [
    "[ui]\nwrap=false\n",
    "[ui]\nwrap=true\n",
    "milk\n",
    `${SQLITE_HEADER}v1`,
    `${SQLITE_HEADER}v2`,
    ...extraContent,
  ])
    await writeFile(join(folder, "content", sha256(text)), text);
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    DESKTOP_PROVIDER,
    {
      predicateType: "rea.desktop-application-capture",
      operation,
      parameters: {},
      result,
      confidence: "observed",
      authority: "controlled-replay",
    },
  );
  await writeFile(join(folder, "capture.json"), JSON.stringify(evidence));
  return folder;
};

/** A SQLite reader that reports one row per retained version's last byte. */
export const readers: DesktopExportReaders = {
  sqlite: async (database) => {
    // A staged write-ahead log, when present, decides the version instead.
    const log = await readFile(`${database}-wal`, "latin1").catch(
      () => undefined,
    );
    const version = (log ?? (await readFile(database, "latin1"))).slice(-2);
    return {
      ok: true,
      view: {
        tables: {
          notes: {
            columns: ["id", "body"],
            primary_key: ["id"],
            rows:
              version === "v1"
                ? [[1, "a"]]
                : [
                    [1, "a"],
                    [2, "b"],
                  ],
            truncated: false,
          },
        },
      },
    };
  },
  dconf: async () => ({
    ok: false,
    error: "unused",
    kind: "read-failed",
    code: null,
    exitCode: null,
    command: null,
    stderr: null,
  }),
  taskReader: runDesktopTaskReader,
};
