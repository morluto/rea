import { appendAll } from "./appendAll.js";
import type { GoBinary } from "./go/goBinary.js";
import type { ReleaseExposureNativeImage } from "./releaseExposure.js";

const filesystemPath = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined || value.length === 0) return null;
  if (
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.includes("\\") ||
    /^[A-Za-z]:[\\/]/u.test(value)
  )
    return value;
  return null;
};

const GO_FLAG_SETTING =
  /^(?:CGO_[A-Z]+FLAGS|-asmflags|-gccgoflags|-gcflags|-ldflags)$/u;
const goProfilePath = (value: string): string | null =>
  value.length === 0 || value === "auto" || value === "off" ? null : value;
const GO_FLAG_FIELD = /"([^"]*)"|'([^']*)'|[^ \t\r\n"'][^ \t\r\n]*/gu;
const GO_FLAG_PATH =
  /(?:^|[ \t\r\n=,])(?:-(?:idirafter|imacros|include|iprefix|iquote|isysroot|isystem|[BFILT]))?((?:\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\{2}[^\\ \t\r\n=,]+\\)[^=,]+)/gu;

const GO_COMPILER_SETTING = /^(?:CGO_[A-Z]+FLAGS|-gccgoflags)$/u;
const GO_COMPILER_PATH_FLAG =
  /^(?:-(?:idirafter|imacros|include|iprefix|iquote|isysroot|isystem|[BFLT]|I(?!-$))=?[ \t\r\n]*|--sysroot(?:=|[ \t\r\n]+|$)|-fprofile-(?:dir|generate|use)=)(.*)$/su;
const LINKER_PATH_FLAG =
  /^(?:-(?!T(?:bss|data|text|(?:ldata|rodata|text)-segment)(?:=|$))[ILRT]|-{1,2}(?:dynamic-linker|dynamic-list|just-symbols|library-path|Map|retain-symbols-file|rpath|rpath-link|script|sysroot|version-script)(?==|$))=?(.*)$/su;
type NativeImageFormat = ReleaseExposureNativeImage["format"];
const DYLD_RUNTIME_TOKEN = /^@(?:executable_path|loader_path|rpath)(?:\/|$)/u;
const LINKER_RUNTIME_TOKENS: Record<NativeImageFormat, RegExp | null> = {
  elf: /^(?:\$(?:ORIGIN|LIB|PLATFORM)\b|\$\{(?:ORIGIN|LIB|PLATFORM)\})/u,
  "mach-o": DYLD_RUNTIME_TOKEN,
  "mach-o-universal": DYLD_RUNTIME_TOKEN,
  pe: null,
};
const LINKER_SEARCH_LIST_FLAG = /^-{1,2}(?:rpath|rpath-link)(?==|$)/u;
const GO_LINKER_PATH_FLAG =
  /^-{1,2}(?:I|L|benchmarkprofile|capturehostobjs|cpuprofile|fipso|importcfg|libgcc|memprofile|o|r|tmpdir)(?:=|$)(.*)$/su;
const GO_COMPILE_PATH_FLAG =
  /^-{1,2}(?:D|I|asmhdr|bench|blockprofile|coveragecfg|cpuprofile|embedcfg|importcfg|linkobj|memprofile|mutexprofile|o|pgoprofile|symabis|traceprofile|trimpath)(?:=|\s+|$)(.*)$/su;
const GO_ASSEMBLE_PATH_FLAG = /^-{1,2}(?:I|o|trimpath)(?:=|\s+|$)(.*)$/su;
const GO_TOOL_PATH_FLAGS = new Map([
  ["-asmflags", GO_ASSEMBLE_PATH_FLAG],
  ["-gcflags", GO_COMPILE_PATH_FLAG],
  ["-ldflags", GO_LINKER_PATH_FLAG],
]);
const GO_PACKAGE_SELECTOR = /^[^\s=-][^\s=]*=(?=-)/u;
const GO_EXTERNAL_LINKER_FLAGS = /^-{1,2}extldflags(?:=(.*))?$/su;

const goFields = (value: string): string[] =>
  [...value.matchAll(GO_FLAG_FIELD)].map(
    ([field, double, single]) => double ?? single ?? field,
  );

const flagPaths = (flags: string[]): string[] =>
  flags.flatMap((flag) =>
    [...flag.matchAll(GO_FLAG_PATH)].flatMap(([, path]) =>
      path === undefined ? [] : [path],
    ),
  );

const attachedOperand = (flag: string, attached: string): string | undefined =>
  attached.length > 0 || flag.endsWith("=") ? attached : undefined;

const linkerPaths = (
  flags: string[],
  format: NativeImageFormat,
  onAmbiguousLinkerR: () => void,
): { paths: string[]; searchPaths: string[]; remaining: string[] } => {
  const paths: string[] = [];
  const searchPaths: string[] = [];
  const remaining: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === undefined) continue;
    const attached = LINKER_PATH_FLAG.exec(flag)?.[1];
    if (attached === undefined) {
      remaining.push(flag);
      continue;
    }
    const argument = attachedOperand(flag, attached) ?? flags[++index];
    if (!argument) continue;
    if (LINKER_SEARCH_LIST_FLAG.test(flag)) {
      appendAll(searchPaths, searchListEntries(argument, format));
      continue;
    }
    if (
      flag.startsWith("-R") &&
      format === "elf" &&
      LINKER_RUNTIME_TOKENS.elf?.test(argument) === true
    ) {
      onAmbiguousLinkerR();
      continue;
    }
    if (/^-{1,2}Map(?:=|$)/u.test(flag) && argument === "-") continue;
    paths.push(argument);
  }
  return { paths, searchPaths, remaining };
};

const GO_TRIMPATH_FLAG = /^-{1,2}trimpath(?:=|\s+|$)/u;

const trimpathPaths = (value: string): string[] => {
  const paths: string[] = [];
  for (const rewrite of value.split(";")) {
    const arrow = rewrite.lastIndexOf("=>");
    const prefix = arrow < 0 ? rewrite : rewrite.slice(0, arrow);
    if (prefix.length === 0) continue;
    paths.push(prefix);
    if (arrow < 0) continue;
    const replacement = filesystemPath(rewrite.slice(arrow + 2));
    if (replacement !== null) paths.push(replacement);
  }
  return paths;
};

const GO_LINKER_SEARCH_LIST_FLAG = /^-{1,2}r(?:=|\s+|$)/u;

const searchListEntries = (
  list: string,
  format: NativeImageFormat,
): string[] => {
  const token = LINKER_RUNTIME_TOKENS[format];
  return (format === "elf" ? list.split(":") : [list]).filter(
    (entry) => entry.length > 0 && token?.test(entry) !== true,
  );
};

const splitForwardedLinkerFlags = (
  flags: string[],
): { compiler: string[]; linker: string[]; paths: string[] } => {
  const compiler: string[] = [];
  const linker: string[] = [];
  const paths: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === undefined) continue;
    const attached = GO_COMPILER_PATH_FLAG.exec(flag)?.[1];
    if (attached !== undefined) {
      const argument = attachedOperand(flag, attached) ?? flags[++index];
      if (argument) paths.push(argument);
    } else if (flag === "-Xlinker" && flags[index + 1] !== undefined) {
      const forwarded = flags[index + 1];
      if (forwarded !== undefined) linker.push(forwarded);
      index += 1;
    } else if (flag.startsWith("-Wl,"))
      appendAll(linker, flag.slice(4).split(","));
    else compiler.push(flag);
  }
  return { compiler, linker, paths };
};

const LINKER_DYLD_VALUE_FLAG =
  /^-{1,2}(?:dylib_file|dylib_install_name|install_name|rpath)$/u;

const responseFilePaths = (args: string[], pathFlag: RegExp): string[] =>
  args.flatMap((arg, index) => {
    if (!arg.startsWith("@")) return [];
    const path = arg.slice(1);
    const previous = args[index - 1];
    return path.length === 0 ||
      (previous !== undefined &&
        (pathFlag.exec(previous)?.[1] === "" ||
          LINKER_DYLD_VALUE_FLAG.test(previous)))
      ? []
      : [path];
  });

const compilerPaths = (
  value: string,
  format: NativeImageFormat,
  onAmbiguousLinkerR: () => void,
): string[] => {
  const { compiler, linker, paths } = splitForwardedLinkerFlags(
    goFields(value),
  );
  const extracted = linkerPaths(linker, format, onAmbiguousLinkerR);
  return [
    ...flagPaths([...compiler, ...extracted.remaining]),
    ...paths,
    ...extracted.paths,
    ...responseFilePaths(compiler, GO_COMPILER_PATH_FLAG),
    ...responseFilePaths(extracted.remaining, LINKER_PATH_FLAG),
    ...extracted.searchPaths,
  ];
};

const goToolOperandPaths = (
  flag: string,
  argument: string,
  pathFlag: RegExp | undefined,
  format: NativeImageFormat,
): string[] => {
  if (
    pathFlag === GO_LINKER_PATH_FLAG &&
    /^-{1,2}libgcc(?:=|$)/u.test(flag) &&
    argument === "none"
  )
    return [];
  if (GO_TRIMPATH_FLAG.test(flag)) return trimpathPaths(argument);
  return GO_LINKER_SEARCH_LIST_FLAG.test(flag)
    ? searchListEntries(argument, format)
    : [argument];
};

const goSettingPaths = (
  key: string,
  value: string,
  format: NativeImageFormat,
  onAmbiguousLinkerR: () => void,
): string[] => {
  if (GO_COMPILER_SETTING.test(key))
    return compilerPaths(value, format, onAmbiguousLinkerR);
  const pathFlag = GO_TOOL_PATH_FLAGS.get(key);
  const fields = goFields(value);
  const paths: string[] = [];
  const external: string[] = [];
  const remaining: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field === undefined) continue;
    const flag = index === 0 ? field.replace(GO_PACKAGE_SELECTOR, "") : field;
    const attached = pathFlag?.exec(flag)?.[1];
    if (attached !== undefined) {
      const argument = attachedOperand(flag, attached) ?? fields[++index];
      if (argument)
        appendAll(paths, goToolOperandPaths(flag, argument, pathFlag, format));
      continue;
    }
    const externalFlags = GO_EXTERNAL_LINKER_FLAGS.exec(flag);
    if (externalFlags !== null) {
      const argument = externalFlags[1] ?? fields[++index];
      if (argument !== undefined) external.push(argument);
      continue;
    }
    remaining.push(field);
    if (/^-{1,2}X$/u.test(flag)) {
      const argument = fields[++index];
      if (argument !== undefined) remaining.push(argument);
    }
  }
  return [
    ...flagPaths(remaining),
    ...paths,
    ...external.flatMap((flags) =>
      compilerPaths(flags, format, onAmbiguousLinkerR),
    ),
  ];
};

export const goBuildPaths = (
  module: NonNullable<GoBinary["build_info"]>["module"],
  format: NativeImageFormat,
): { readonly paths: string[]; readonly ambiguousLinkerR: boolean } => {
  const paths = new Set<string>();
  let ambiguousLinkerR = false;
  const add = (value: string | null | undefined) => {
    const path = filesystemPath(value);
    if (path !== null) paths.add(path);
  };
  add(module.path);
  add(module.main?.path);
  add(module.main?.replacement?.path);
  for (const dependency of module.dependencies) {
    add(dependency.path);
    add(dependency.replacement?.path);
  }
  for (const setting of module.settings) {
    if (setting.key === "-pgo") {
      const path = goProfilePath(setting.value);
      if (path !== null) paths.add(path);
      continue;
    }
    if (!GO_FLAG_SETTING.test(setting.key)) continue;
    for (const path of goSettingPaths(
      setting.key,
      setting.value,
      format,
      () => {
        ambiguousLinkerR = true;
      },
    ))
      paths.add(path);
  }
  return { paths: [...paths], ambiguousLinkerR };
};
