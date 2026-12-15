import { zipEntry, zipView } from "./zipView.js";
import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import { evaluateTaskChecks } from "./appTaskChecks.js";
import { draftTaskFiles, type TaskDraftFile } from "./appTaskDraft.js";
import { leftOutFiles } from "./appExportUnowned.js";
import type { DesktopStatePath } from "./desktopState.js";
import { xmlView } from "./stateFormats.js";

export const expectedValueCheck = (
  file: string,
  pointer: string,
  value: JsonValue,
) => ({ kind: "value_equals", file, pointer, value });

type Format = DesktopStatePath["format"];
type Role = DesktopStatePath["role"];

/** A file's state at checkpoint 0 (the seed) and 1 (the end); a null view is a file absent there. */
export const statePath = (
  role: Role,
  format: Format,
  before: JsonValue | null,
  after: JsonValue | null,
  checkpoints: readonly [string, string] = ["seed", "end"],
): DesktopStatePath => ({
  path: "/home/ada/x",
  home_path: "x",
  role,
  reasons: [],
  format,
  versions: [before, after].map((view, index) => ({
    checkpoint_index: index,
    checkpoint: index === 0 ? checkpoints[0] : checkpoints[1],
    present: view !== null,
    sha256: view === null ? null : String(index).repeat(64),
    format: view === null ? null : format,
    view,
    view_error: null,
  })),
  changes: [],
});

/** Draft the served files from seed to end using the export's selections and state directories. */
export const draftOf = (
  files: Record<string, DesktopStatePath>,
  selected: readonly string[] = [],
  stateDirectories: readonly string[] = [],
  served: (home: string) => boolean = () => true,
): readonly TaskDraftFile[] => {
  const byHome = new Map(Object.entries(files));
  return draftTaskFiles(
    byHome,
    served,
    { seed: 0, end: 1 },
    leftOutFiles(byHome, stateDirectories, selected),
  );
};

/** An XML text's view, which a test's own text always has. */
export const xml = (text: string): JsonValue => {
  const view = xmlView(text);
  if (view === undefined) throw new Error(`not XML: ${text}`);
  return view;
};

export const draftFile = (
  file: string,
  format: Format,
  before: JsonValue,
  after: JsonValue,
  role: Role = "document",
): TaskDraftFile => {
  const [drafted] = draftOf({ [file]: statePath(role, format, before, after) });
  if (drafted === undefined) throw new Error("the file did not change");
  return drafted;
};

/** The one drafted file of an XML file's two saves. */
export const xmlDraft = (
  before: string,
  after: string,
  {
    role = "document",
    file = "Documents/doc.xml",
  }: { role?: Role; file?: string } = {},
): TaskDraftFile => draftFile(file, "xml", xml(before), xml(after), role);

/** Which checks pass on a file view, in order. */
export const passing = (
  file: string,
  view: JsonValue,
  checks: readonly DesktopTaskCheckInput[],
  format: Format = "xml",
): boolean[] =>
  evaluateTaskChecks(
    checks.map((check, index) => ({ ...check, id: `c${String(index)}` })),
    new Map([[file, { format, view }]]),
  ).map(({ passed }) => passed);

/** The pointer a check reads, when it reads one. */
export const pointerOf = (check: DesktopTaskCheckInput): string | undefined =>
  "pointer" in check ? check.pointer : undefined;

export const jsonStateArchive = (value: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return zipView(
    [
      zipEntry(
        {
          name: "state.json",
          size: bytes.length,
          compressedSize: bytes.length,
          method: 8,
          encrypted: false,
        },
        bytes,
      ),
    ],
    1,
  );
};
