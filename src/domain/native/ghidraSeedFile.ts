import { nativeAddressCoordinateInputSchema } from "./nativeAddress.js";
import { ConfigurationError } from "../configurationErrors.js";
import { err, ok, type Result } from "../result.js";

/**
 * The `REA_GHIDRA_SEED_FILE` text format: `address<TAB>kind[<TAB>name]`
 * lines that Ghidra applies before analysis. il2cpp writes these files and
 * the Ghidra provider reads them, so the format and its limits live here.
 */
export const MAX_GHIDRA_SEED_BYTES = 32 * 1024 * 1024;
export const MAX_GHIDRA_SEED_ENTRIES = 1_000_000;
export const MAX_GHIDRA_SEED_NAME_LENGTH = 2000;

export type GhidraSeedKind = "function" | "code" | "label";
export interface GhidraSeedEntry {
  readonly space?: string;
  readonly address: bigint;
  readonly kind: GhidraSeedKind;
  readonly name?: string;
}

/** A configuration error naming one seed file line. */
export const ghidraSeedLineError = (line: number, constraint: string) =>
  new ConfigurationError("Invalid REA environment configuration", {
    settings: [
      {
        setting: "REA_GHIDRA_SEED_FILE",
        constraint: `line ${line}: ${constraint}`,
      },
    ],
  });

const decodedAddressSpace = (space: string | null): string => {
  if (space === null) return "";
  const bytes: number[] = [];
  for (let index = 0; index < space.length;) {
    if (space[index] === "%") {
      bytes.push(Number.parseInt(space.slice(index + 1, index + 3), 16));
      index += 3;
    } else {
      bytes.push(space.charCodeAt(index));
      index += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
};

/**
 * Parse `address<TAB>kind[<TAB>name]` lines. Blank lines and `#` comments are
 * ignored. Addresses are hexadecimal offsets with an optional encoded address space.
 */
export const parseGhidraSeeds = (
  text: string,
): Result<readonly GhidraSeedEntry[], ConfigurationError> => {
  const entries: GhidraSeedEntry[] = [];
  const seen = new Set<string>();
  let start = 0;
  for (let number = 1; start < text.length; number++) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const raw = text.slice(start, end);
    start = end + 1;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "" || line.startsWith("#")) continue;
    const fields = line.split("\t");
    if (fields.length < 2 || fields.length > 3)
      return err(
        ghidraSeedLineError(number, "expected address<TAB>kind[<TAB>name]"),
      );
    const [address, kind, name] = fields;
    const coordinate = nativeAddressCoordinateInputSchema.safeParse(address);
    if (!coordinate.success || coordinate.data.offset > 0xffffffffffffffffn)
      return err(
        ghidraSeedLineError(
          number,
          "address must be 0x-prefixed hex, optionally qualified by an encoded address space",
        ),
      );
    if (kind !== "function" && kind !== "code" && kind !== "label")
      return err(
        ghidraSeedLineError(number, "kind must be function, code or label"),
      );
    if (
      name !== undefined &&
      (name.length === 0 ||
        name.length > MAX_GHIDRA_SEED_NAME_LENGTH ||
        /[\s\0]/u.test(name))
    )
      return err(
        ghidraSeedLineError(
          number,
          `name must be 1..${MAX_GHIDRA_SEED_NAME_LENGTH} characters without whitespace`,
        ),
      );
    if (kind === "label" && name === undefined)
      return err(ghidraSeedLineError(number, "a label seed requires a name"));
    if (kind === "code" && name !== undefined)
      return err(
        ghidraSeedLineError(
          number,
          "a code seed takes no name; add a label seed",
        ),
      );
    const value = coordinate.data.offset;
    const key = `${decodedAddressSpace(coordinate.data.space)}:${value.toString(16)}:${kind}`;
    if (seen.has(key))
      return err(
        ghidraSeedLineError(number, `duplicate ${kind} seed at ${address}`),
      );
    seen.add(key);
    entries.push({
      address: value,
      ...(coordinate.data.space === null
        ? {}
        : { space: coordinate.data.space }),
      kind,
      ...(name === undefined ? {} : { name }),
    });
    if (entries.length > MAX_GHIDRA_SEED_ENTRIES)
      return err(
        ghidraSeedLineError(
          number,
          `more than ${MAX_GHIDRA_SEED_ENTRIES} seed entries`,
        ),
      );
  }
  return ok(entries);
};

/** Canonical script input: lowercase addresses, fixed field order, LF endings. */
export const normalizedGhidraSeeds = (
  entries: readonly GhidraSeedEntry[],
): string =>
  entries
    .map(
      (entry) =>
        `${entry.space === undefined ? "" : `${entry.space}:`}0x${entry.address.toString(16)}\t${entry.kind}${entry.name === undefined ? "" : `\t${entry.name}`}\n`,
    )
    .join("");
