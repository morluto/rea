export const BUILTIN_RESOURCE_METHODS = {
  fs: ["open", "openSync", "createReadStream", "createWriteStream"],
  "fs/promises": ["open"],
  net: ["connect", "createConnection"],
  tls: ["connect"],
} as const;

type ReleaseMethod = "close" | "destroy" | "end";
export interface BuiltinResourceReleaseMember {
  readonly owner: "instance" | "prototype";
  readonly definingPrototypeDepth?: number;
  readonly delegates?: readonly ReleaseMethod[];
}
const inherited = { owner: "prototype" } as const;

const releases: Readonly<
  Record<string, Partial<Record<ReleaseMethod, BuiltinResourceReleaseMember>>>
> = {
  "fs:createReadStream": {
    close: {
      owner: "prototype",
      definingPrototypeDepth: 1,
      delegates: ["destroy"],
    },
    destroy: { owner: "prototype", definingPrototypeDepth: 2 },
  },
  "fs:createWriteStream": {
    close: {
      owner: "prototype",
      definingPrototypeDepth: 1,
      delegates: ["end", "destroy"],
    },
    destroy: { owner: "prototype", definingPrototypeDepth: 2 },
    end: { owner: "prototype", definingPrototypeDepth: 2 },
  },
  "fs/promises:open": { close: { owner: "instance" } },
  "net:connect": { destroy: inherited, end: inherited },
  "net:createConnection": { destroy: inherited, end: inherited },
  "tls:connect": { destroy: inherited, end: inherited },
};

export const builtinResourceReleases = (specifier: string, method: string) =>
  releases[`${specifier}:${method}`];

export const BUILTIN_RESOURCE_SPECIFIERS = Object.keys(
  BUILTIN_RESOURCE_METHODS,
);
