import { z } from "zod";

/**
 * Whole-path glob over recorded inventory logical paths. `*` and `?` stay
 * within one segment; a `**` segment spans zero or more segments, or at the
 * end every path below. Other characters are literal and case-sensitive.
 */
export const inventoryPathGlobSchema = z
  .string()
  .min(1)
  .refine(
    (glob) =>
      glob
        .split("/")
        .every(
          (segment) =>
            segment !== "" && (segment === "**" || !segment.includes("**")),
        ),
    "Expected a relative glob without empty segments; ** must be a whole segment",
  );

/**
 * Match one segment with `*` and `?` over code points. The single retry
 * point bounds work to pattern length times segment length.
 */
const matchSegment = (
  pattern: readonly string[],
  text: readonly string[],
): boolean => {
  let at = 0;
  let cursor = 0;
  let star = -1;
  let resume = 0;
  while (cursor < text.length) {
    const token = pattern[at];
    if (token === "*") {
      star = at++;
      resume = cursor;
    } else if (
      token !== undefined &&
      (token === "?" || token === text[cursor])
    ) {
      at++;
      cursor++;
    } else if (star >= 0) {
      at = star + 1;
      cursor = ++resume;
    } else return false;
  }
  while (pattern[at] === "*") at++;
  return at === pattern.length;
};

/** Compile a parsed glob to a matcher whose work is polynomial in its inputs. */
export const compileInventoryPathGlob = (
  glob: string,
): ((path: string) => boolean) => {
  if (glob === "**") return () => true;
  if (!glob.includes("*") && !glob.includes("?"))
    return (path) => path === glob;
  const segments = glob.split("/").map((segment) => {
    if (segment === "**") return segment;
    if (!segment.includes("*") && !segment.includes("?"))
      return (part: string) => part === segment;
    const pattern = Array.from(segment);
    return (part: string) => matchSegment(pattern, Array.from(part));
  });
  // After one leading **, a single remaining segment can match only the
  // final name. Keep root entries eligible without splitting every path.
  const name = segments[1];
  if (
    segments.length === 2 &&
    segments[0] === "**" &&
    typeof name === "function"
  )
    return (path) => name(path.slice(path.lastIndexOf("/") + 1));
  return (path) => {
    const parts = path.split("/");
    let patternIndex = 0;
    let pathIndex = 0;
    let globstar = -1;
    let resume = 0;
    while (pathIndex < parts.length) {
      const segment = segments[patternIndex];
      if (segment === "**") {
        if (patternIndex === segments.length - 1) return true;
        // Try zero segments first. Only the most recent ** needs to grow.
        globstar = patternIndex++;
        resume = pathIndex;
      } else if (segment?.(parts[pathIndex]!) === true) {
        patternIndex++;
        pathIndex++;
      } else if (globstar >= 0) {
        patternIndex = globstar + 1;
        pathIndex = ++resume;
      } else return false;
    }
    // A trailing ** requires at least one descendant segment.
    return patternIndex === segments.length;
  };
};
