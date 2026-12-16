import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { isPathWithinRoot } from "../../domain/localPath.js";
import { withinRoots } from "../../domain/desktop/appExportUnowned.js";
import {
  consentFileSchema,
  MAX_WITHHELD_BYTES,
  namedWithheldPaths,
  SIGN_IN_END,
  SIGN_IN_START,
  withheldFiles,
  withheldSettings,
  type WithheldFile,
  type WithholdSelection,
} from "../../domain/desktop/appWithheld.js";
import type { DesktopApplicationCapture } from "../../domain/desktop/desktopCapture.js";
import {
  versionAt,
  type DesktopApplicationState,
  type DesktopStatePath,
} from "../../domain/desktop/desktopState.js";
import { isWithinAny } from "../../domain/desktop/desktopStateDiff.js";
import { safeParseUtf8Json } from "../../domain/safeJson.js";
import { RegularFileCleanupFailure } from "../../filesystem/OwnedRegularFile.js";
import { readRegularFile } from "../../process/RegularFileRead.js";
import type { SeedVersion } from "./DesktopExportFiles.js";
import { refuse } from "./DesktopExportInstall.js";
import {
  planOutputTree,
  writeOutputTree,
  type DesktopOutputPlan,
  type DesktopOutputCompletion,
} from "./DesktopOutputTree.js";
import {
  withRetainedContent,
  type RetainedContent,
} from "./DesktopRetainedContent.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { isRecord } from "../../kernel/isRecord.js";

const OPERATION = "export_desktop_application";
const SEED_MAX_BYTES = 1024 * 1024 * 1024;
const EMPTY_SHA256 = createHash("sha256").digest("hex");

export interface WithheldRequest {
  readonly withhold?: WithholdSelection | undefined;
  readonly seedWithheld?: boolean | undefined;
  readonly consent?: string | undefined;
}

export interface WithheldPlan {
  readonly seeds: ReadonlyMap<string, SeedVersion>;
  readonly textSeeds: readonly string[];
  readonly withheld: readonly WithheldFile[];
  readonly consented: readonly string[];
  readonly consent: string | undefined;
}

const readConsent = async (path: string | undefined) => {
  if (path === undefined) return undefined;
  let bytes: Buffer;
  try {
    bytes = await readRegularFile(path, { symlinks: "reject" });
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    throw refuse(
      `The consent file ${path} could not be read as a stable regular file.`,
      "consent",
      "Pass the original consent record as a readable regular file and keep it unchanged while exporting.",
    );
  }
  const parsed = safeParseUtf8Json(bytes);
  const consent = parsed.ok
    ? consentFileSchema.safeParse(parsed.value)
    : undefined;
  if (consent?.success !== true)
    throw refuse(
      `The consent file ${path} is not a consent record REA writes.`,
      "consent",
      "Pass the consent.json record_build_consent's records were written to.",
    );
  return consent.data;
};

const refuseWithheldCopies = (
  seeds: ReadonlyMap<string, SeedVersion>,
  left: ReadonlySet<string>,
) => {
  const withheld = new Map(
    [...left].flatMap((file) => {
      const digest = seeds.get(file)?.sha256;
      return digest === undefined || digest === EMPTY_SHA256
        ? []
        : [[digest, file] as const];
    }),
  );
  const copies = [...seeds].flatMap(([home, { sha256 }]) => {
    const original = withheld.get(sha256);
    return left.has(home) || original === undefined
      ? []
      : [`${home} (a copy of ${original})`];
  });
  if (copies.length > 0)
    throw refuse(
      `The seed holds withheld bytes under another name: ${copies.join(", ")}, so REA wrote no bundle.`,
      "withhold",
      "Trash each copy in the app or the file manager before marking seed and capture again, or name it in withhold too, then export again.",
    );
};

export const planWithheld = async (
  request: WithheldRequest,
  capture: DesktopApplicationCapture,
  state: {
    readonly app: string;
    readonly homePath: (path: string) => string | null;
    readonly paths: readonly string[];
    readonly seeds: ReadonlyMap<string, SeedVersion>;
    readonly textSeeds: readonly string[];
  },
): Promise<WithheldPlan> => {
  const files = withheldFiles(
    capture.state.checkpoints,
    state.homePath,
    state.paths,
    request.withhold ?? {},
  );
  if (!files.ok)
    throw refuse(
      `REA cannot withhold the sign-in state: ${files.error}.`,
      "withhold",
      `Mark ${SIGN_IN_START} before signing in and ${SIGN_IN_END} after it, and name only files under the owned paths.`,
    );
  const seedFiles = [...state.seeds.keys()];
  const named = namedWithheldPaths(
    request.withhold?.paths ?? [],
    state.homePath,
    state.paths,
  );
  const unmatched = (named.ok ? named.value : []).filter(
    (path) => !seedFiles.some((file) => isWithinAny(file, [path])),
  );
  if (unmatched.length > 0)
    throw refuse(
      `${unmatched.join(", ")} names no file the seed holds, so REA cannot tell what to withhold.`,
      "withhold",
      "Name each file, or the folder holding it, as the draft's files list them.",
    );
  const consent = await readConsent(request.consent);
  const seeded =
    files.value.length === 0
      ? []
      : seedFiles.filter(withinRoots(files.value)).sort();
  const shipped =
    consent === undefined ? undefined : `${JSON.stringify(consent, null, 2)}\n`;
  if (request.seedWithheld === true) {
    if (consent?.consents.some(({ kind }) => kind === "seed_sign_in") !== true)
      throw refuse(
        "Seeding the withheld sign-in state needs the person's consent to it, and the consent file holds none.",
        "seed_withheld",
        "Ask the person whether the bundle may hold their signed-in state, record their answer with record_build_consent, kind seed_sign_in, and export again; or export without seeding it.",
      );
    return { ...state, withheld: [], consented: seeded, consent: shipped };
  }
  const left = new Set(seeded);
  refuseWithheldCopies(state.seeds, left);
  return {
    seeds: new Map([...state.seeds].filter(([home]) => !left.has(home))),
    textSeeds: state.textSeeds.filter((home) => !left.has(home)),
    withheld: withheldSettings(state.app, seeded),
    consented: [],
    consent: shipped,
  };
};

const dconfKeys = (
  version: DesktopStatePath["versions"][number] | undefined,
): ReadonlyMap<string, string> => {
  const view = version?.present === true ? version.view : null;
  const groups = isRecord(view) ? view.groups : undefined;
  if (typeof groups !== "object" || groups === null || Array.isArray(groups))
    return new Map();
  return new Map(
    Object.entries(groups).flatMap(([group, keys]) =>
      isRecord(keys)
        ? Object.entries(keys).map(
            ([key, value]) =>
              [`${group}/${key}`, JSON.stringify(value)] as const,
          )
        : [],
    ),
  );
};

export const refuseSignInDconf = (
  request: WithheldRequest,
  state: DesktopApplicationState,
  seed: number,
): void => {
  const { from, to } = request.withhold ?? {};
  if (from === undefined || to === undefined || request.seedWithheld === true)
    return;
  const database = state.paths.find(
    (path) => path.format === "dconf" && path.role === "application_state",
  );
  if (database === undefined) return;
  const at = (index: number) => dconfKeys(versionAt(database, index));
  const { checkpoints } = state.capture;
  const before = at(checkpoints.indexOf(from));
  const after = at(checkpoints.indexOf(to));
  const changed = [...at(seed)]
    .filter(
      ([key, value]) =>
        after.get(key) !== before.get(key) && value !== before.get(key),
    )
    .map(([key]) => key);
  if (changed.length > 0)
    throw refuse(
      `The app's dconf keys ${changed.join(", ")} changed between ${from} and ${to}, and the seed holds them, but REA withholds files, not dconf keys, so it wrote no bundle.`,
      "withhold",
      "If the person consents to ship them, record it with record_build_consent, kind seed_sign_in, and export with seed_sign_in; otherwise capture again on a new build computer, signing out of the app before marking seed.",
    );
};

const readWithheld = async (
  content: RetainedContent,
  withheld: readonly WithheldFile[],
  seeds: ReadonlyMap<string, SeedVersion>,
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, Buffer>> => {
  const bytes = new Map<string, Buffer>();
  for (const { file } of withheld) {
    const digest = seeds.get(file)?.sha256;
    const read =
      digest === undefined ? undefined : await content.read(digest, signal);
    if (read?.ok !== true)
      throw refuse(
        `The retained content of ~/${file} could not be read.`,
        "withhold",
        "Capture again.",
      );
    if (read.value.length > MAX_WITHHELD_BYTES)
      throw refuse(
        `~/${file} holds ${String(read.value.length)} bytes, more than the ${String(MAX_WITHHELD_BYTES)} a setting can take back at run time.`,
        "withhold",
        "Withhold only the file that holds the sign-in or licence, or seed it with the person's consent.",
      );
    bytes.set(file, read.value);
  }
  return bytes;
};

const writeWithheldCopy = (
  directory: DesktopOutputPlan,
  files: ReadonlyMap<string, Buffer>,
  signal: AbortSignal | undefined,
): Promise<DesktopOutputCompletion> =>
  writeOutputTree(
    directory,
    async (tree) => {
      for (const [file, bytes] of files)
        await tree.write(
          file,
          Readable.from([bytes]),
          {
            bytes: bytes.length,
            sha256: sha256Hex(bytes),
          },
          signal,
        );
    },
    { operation: OPERATION, field: "withheld_copy" },
    signal,
  );

const refuseCopyInBundle = (
  copy: DesktopOutputPlan,
  bundle: DesktopOutputPlan,
) => {
  if (
    isPathWithinRoot(bundle.physical, copy.physical) ||
    isPathWithinRoot(copy.physical, bundle.physical)
  )
    throw refuse(
      `The withheld copy ${copy.requested} lies in the bundle ${bundle.requested}, or holds it, so the withheld files would ship with it.`,
      "withheld_copy",
      "Name a copy folder outside the bundle's folder.",
    );
};

export const withheldCopy = async (
  request: {
    readonly capture: string;
    readonly directory: string;
    readonly withheldCopy?: string | undefined;
  },
  plan: { readonly withheld?: readonly WithheldFile[] | undefined },
  captured: ReadonlyMap<string, SeedVersion>,
  signal: AbortSignal | undefined,
): Promise<{
  readonly bundle: DesktopOutputPlan;
  readonly write: () => Promise<DesktopOutputCompletion | undefined>;
}> => {
  const directory = request.withheldCopy;
  const withheld = plan.withheld ?? [];
  const bundle = await planOutputTree(request.directory, {
    operation: OPERATION,
    field: "directory",
  });
  const copy =
    directory === undefined
      ? undefined
      : await planOutputTree(directory, {
          operation: OPERATION,
          field: "withheld_copy",
        });
  if (copy !== undefined) refuseCopyInBundle(copy, bundle);
  if (withheld.length === 0)
    return { bundle, write: () => Promise.resolve(undefined) };
  const files = await withRetainedContent(
    request.capture,
    (content) => readWithheld(content, withheld, captured, signal),
    SEED_MAX_BYTES,
  );
  return {
    bundle,
    write: () =>
      copy === undefined
        ? Promise.resolve(undefined)
        : writeWithheldCopy(copy, files, signal),
  };
};
