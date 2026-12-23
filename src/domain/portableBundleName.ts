import { z } from "zod";

import { normalizeHttpHostname } from "./httpHostname.js";
import { WINDOWS_DEVICE_NAME_STEMS } from "./portablePathSegment.js";
import { declaredByPatterns } from "./schemaConstraints.js";
import { err, ok, type Result } from "./result.js";

export const PORTABLE_BUNDLE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const PORTABLE_BUNDLE_NAME_MAX_LENGTH = 63;
export const PORTABLE_BUNDLE_NAME_CONSTRAINT = `a kebab-case label of at most ${String(PORTABLE_BUNDLE_NAME_MAX_LENGTH)} characters, excluding Windows device names, that remains unchanged as an HTTP service hostname`;
const WINDOWS_RESERVED_NAME = new RegExp(
  `^(?:${WINDOWS_DEVICE_NAME_STEMS})$`,
  "u",
);
const NUMERIC_HOSTNAME_NAME = /^(?:[0-9]+|0x[0-9a-f]*)$/u;

export type PortableBundleNameFailure = "format" | "reserved" | "hostname";

export const parsePortableBundleName = (
  name: string,
): Result<string, PortableBundleNameFailure> => {
  if (
    !PORTABLE_BUNDLE_NAME_PATTERN.test(name) ||
    name.length > PORTABLE_BUNDLE_NAME_MAX_LENGTH
  )
    return err("format");
  if (WINDOWS_RESERVED_NAME.test(name)) return err("reserved");
  if (normalizeHttpHostname(name) !== name) return err("hostname");
  return ok(name);
};

export const isPortableBundleName = (name: string): boolean =>
  parsePortableBundleName(name).ok;

export const portableBundleNameSchema = declaredByPatterns(
  z
    .string()
    .regex(PORTABLE_BUNDLE_NAME_PATTERN)
    .max(PORTABLE_BUNDLE_NAME_MAX_LENGTH),
  isPortableBundleName,
  {
    excludes: [WINDOWS_RESERVED_NAME, NUMERIC_HOSTNAME_NAME],
    relation: "wider",
  },
  { message: `Expected ${PORTABLE_BUNDLE_NAME_CONSTRAINT}` },
);
