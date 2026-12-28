import { posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  expandDesktopExec,
  tokenizeDesktopExec,
  unwrapDesktopCommand,
  type DesktopExecContext,
} from "./desktopEntry.js";

export type LaunchDocument =
  | { readonly kind: "seed"; readonly document: string }
  | { readonly kind: "captured" }
  | { readonly kind: "empty" }
  | { readonly kind: "none"; readonly reason: string };

export type EmbeddedSeedArgument = {
  readonly index: number;
  readonly prefix: string;
  readonly path: string;
  readonly suffix: string;
};

export type TraversingSeedPath =
  | { readonly kind: "mapped"; readonly path: string }
  | { readonly kind: "unobserved" };

type MapTraversal = (
  absolutePath: string,
  as: "explicit" | "inferred",
) => TraversingSeedPath | undefined;

export const capturedFileUrl = (
  value: string,
): { readonly url: URL; readonly path: string } | undefined => {
  if (!/^file:/iu.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "file:") return undefined;
    const path = posix.normalize(fileURLToPath(url, { windows: false }));
    url.pathname = posix.normalize(url.pathname);
    return { url, path };
  } catch {
    return undefined;
  }
};

const homePathOf = (
  argument: string,
  home: string,
  workingDirectory: string,
  known: (path: string) => boolean,
  knownSeed: (path: string) => boolean,
  mapOutside?: (path: string) => string | null,
  mapTraversal?: MapTraversal,
):
  | (({ readonly homePath: string } | { readonly seedPath: string }) & {
      readonly source: string;
      readonly url: URL | undefined;
    })
  | undefined => {
  if (argument === "" || argument.startsWith("-")) return undefined;
  let input = argument;
  let parsedUrl: URL | undefined;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(argument)) {
    const candidate = posix.resolve(workingDirectory, argument);
    if (candidate.startsWith(`${home}/`)) {
      const relative = candidate.slice(home.length + 1);
      if (known(relative))
        return { homePath: relative, source: candidate, url: undefined };
    }
    const parsed = capturedFileUrl(argument);
    if (parsed === undefined) return undefined;
    input = parsed.path;
    parsedUrl = parsed.url;
  }
  if (parsedUrl === undefined && mapTraversal !== undefined) {
    const absolute = posix.isAbsolute(input);
    const raw = absolute ? input : `${workingDirectory}/${input}`;
    const replayed = mapTraversal(raw, absolute ? "explicit" : "inferred");
    if (replayed?.kind === "unobserved") return undefined;
    if (replayed?.kind === "mapped")
      return { seedPath: replayed.path, source: raw, url: undefined };
  }
  const path = posix.resolve(workingDirectory, input);
  if (path.startsWith(`${home}/`))
    return {
      homePath: path.slice(home.length + 1),
      source: path,
      url: parsedUrl,
    };
  const mapped = mapOutside?.(path);
  return mapped !== undefined && mapped !== null && knownSeed(mapped)
    ? { seedPath: mapped, source: path, url: parsedUrl }
    : undefined;
};

export const openSeedDocument = (
  argv: readonly string[],
  facts: {
    readonly home: string;
    readonly workingDirectory: string;
    readonly exec: string | null;
    readonly execContext?: DesktopExecContext;
    readonly documents: readonly string[];
    readonly isDocument: (homePath: string) => boolean;
    readonly spell?: (homePath: string) => string;
    readonly launchDirectory?: string;
    readonly isCaptured?: (homePath: string) => boolean;
    readonly mapOutside?: (absolutePath: string) => string | null;
    readonly mapTraversal?: MapTraversal;
  },
): {
  readonly argv: readonly string[];
  readonly opens: LaunchDocument;
  readonly embeddedSeed?: EmbeddedSeedArgument;
} => {
  const { home, exec, documents } = facts;
  const spelled = (path: string) => facts.spell?.(path) ?? path;
  const directoryMoved =
    facts.launchDirectory !== undefined &&
    facts.launchDirectory !== facts.workingDirectory;
  const none = (reason: string) => ({
    argv: argvSpelled,
    opens: { kind: "none", reason } as const,
  });
  const isCapturedSeed = (path: string) =>
    facts.isDocument(path) || facts.isCaptured?.(path) === true;
  const namesCaptured = (path: string) => {
    const seedPath = spelled(path);
    return isCapturedSeed(path) || isCapturedSeed(seedPath);
  };
  const absoluteSeed = (path: string) => {
    if (!namesCaptured(path)) return undefined;
    const seedPath = spelled(path);
    return seedPath === path && !directoryMoved
      ? undefined
      : `${home}/${seedPath}`;
  };
  const capturedPathOf = (value: string) =>
    homePathOf(
      value,
      home,
      facts.workingDirectory,
      namesCaptured,
      isCapturedSeed,
      facts.mapOutside,
      facts.mapTraversal,
    );
  const retargetValue = (value: string): string => {
    const parsed = capturedPathOf(value);
    if (parsed === undefined) return value;
    const absolute =
      "seedPath" in parsed
        ? parsed.seedPath === ""
          ? home
          : `${home}/${parsed.seedPath}`
        : absoluteSeed(parsed.homePath);
    if (absolute === undefined) return value;
    if (parsed.url === undefined) return absolute;
    const encoded = pathToFileURL(absolute, { windows: false }).pathname.split(
      "/",
    );
    const original = posix.normalize(parsed.url.pathname).split("/");
    const oldParts = parsed.source.split("/");
    const newParts = absolute.split("/");
    let first = 0;
    while (first < oldParts.length && oldParts[first] === newParts[first]) {
      encoded[first] = original[first] ?? encoded[first]!;
      first += 1;
    }
    let oldEnd = oldParts.length - 1;
    let newEnd = newParts.length - 1;
    while (
      oldEnd >= first &&
      newEnd >= first &&
      oldParts[oldEnd] === newParts[newEnd]
    ) {
      encoded[newEnd] = original[oldEnd] ?? encoded[newEnd]!;
      oldEnd -= 1;
      newEnd -= 1;
    }
    const prefix =
      /^file:(?:\/\/(?:localhost)?)?/iu.exec(value)?.[0] ?? "file://";
    const suffix = /[?#].*$/su.exec(value)?.[0] ?? "";
    return `${prefix}${encoded.join("/")}${suffix}`;
  };
  const retarget = (argument: string) => {
    const equals = argument.indexOf("=");
    if (argument.startsWith("-") && equals > 0) {
      const value = argument.slice(equals + 1);
      return `${argument.slice(0, equals + 1)}${retargetValue(value)}`;
    }
    return retargetValue(argument);
  };
  const command = unwrapDesktopCommand(argv);
  const firstArgument = command.argumentIndex;
  const retargetEnvValue = (argument: string) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/u.test(argument)) return argument;
    const split = argument.indexOf("=");
    const value = argument.slice(split + 1);
    return `${argument.slice(0, split + 1)}${retargetValue(value)}`;
  };
  const argvSpelled = argv.map((argument, index) => {
    if (index === 0 || (command.kind === "direct" && index === command.index))
      return argument;
    return index < firstArgument
      ? retargetEnvValue(argument)
      : retarget(argument);
  });
  const named = argv
    .slice(firstArgument)
    .map((argument) => {
      const equals = argument.indexOf("=");
      const value =
        argument.startsWith("-") && equals > 0
          ? argument.slice(equals + 1)
          : argument;
      return capturedPathOf(value);
    })
    .map((path) =>
      path === undefined
        ? undefined
        : "seedPath" in path
          ? path.seedPath
          : spelled(path.homePath),
    );
  if (named.some((path) => path !== undefined && facts.isDocument(path)))
    return {
      argv: argvSpelled,
      opens: { kind: "captured" },
    };
  const [document] = documents;
  if (document === undefined)
    return { argv: argvSpelled, opens: { kind: "empty" } };
  if (documents.length > 1)
    return none(
      `the seed holds ${String(documents.length)} documents (${documents.map((path) => `~/${path}`).join(", ")}) and the app opens one only when it holds exactly one`,
    );
  if (exec === null)
    return none(
      "the capture launched the program without a desktop entry, so whether it takes a file is unknown",
    );
  const tokens = tokenizeDesktopExec(exec);
  if (!tokens.ok) return none("the captured Exec cannot be expanded");
  const expanded = expandDesktopExec(
    tokens.value,
    facts.execContext ?? { name: null, icon: null, location: null },
    [],
  );
  if (!expanded.ok) return none("the captured Exec cannot be expanded");
  const slot = expanded.value.fileArgument;
  if (slot === undefined)
    return none(
      "its desktop entry's Exec takes no file (no %f, %F, %u or %U field code)",
    );
  const path = `${home}/${document}`;
  const opens = { kind: "seed", document } as const;
  if (slot.kind === "standalone" && slot.index === expanded.value.argv.length)
    return { argv: [...argvSpelled, path], opens };
  if (
    slot.index < firstArgument ||
    !expanded.value.argv.every((argument, index) => argv[index] === argument)
  )
    return none(
      slot.kind === "embedded"
        ? "the embedded file argument could not be located in the captured launch command"
        : "the file argument position could not be located in the captured launch command",
    );
  if (slot.kind === "standalone")
    return {
      argv: [
        ...argvSpelled.slice(0, slot.index),
        path,
        ...argvSpelled.slice(slot.index),
      ],
      opens,
    };
  const replaceCount = slot.prefix.length + slot.suffix.length > 0 ? 1 : 0;
  return {
    argv: [
      ...argvSpelled.slice(0, slot.index),
      `${slot.prefix}${path}${slot.suffix}`,
      ...argvSpelled.slice(slot.index + replaceCount),
    ],
    opens,
    embeddedSeed: {
      index: slot.index,
      prefix: slot.prefix,
      path,
      suffix: slot.suffix,
    },
  };
};
