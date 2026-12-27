import { z } from "zod";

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

export const compileInventoryPathGlob = (
  glob: string,
): ((path: string) => boolean) => {
  if (glob === "**") return () => true;
  if (!glob.includes("*") && !glob.includes("?"))
    return (path) => path === glob;
  if (glob.endsWith("/**")) {
    const prefix = glob.slice(0, -2);
    if (!prefix.includes("*") && !prefix.includes("?"))
      return (path) => path.startsWith(prefix);
  }
  const segments = glob.split("/").map((segment) => {
    if (segment === "**") return segment;
    if (segment === "*") return () => true;
    if (!segment.includes("?")) {
      const star = segment.indexOf("*");
      if (star === -1) return (part: string) => part === segment;
      if (
        star === segment.lastIndexOf("*") &&
        !/\p{Surrogate}/u.test(segment)
      ) {
        const prefix = segment.slice(0, star);
        const suffix = segment.slice(star + 1);
        const minimumLength = prefix.length + suffix.length;
        return (part: string) =>
          part.length >= minimumLength &&
          part.startsWith(prefix) &&
          part.endsWith(suffix);
      }
    }
    const pattern = Array.from(segment);
    return (part: string) => matchSegment(pattern, Array.from(part));
  });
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
    return patternIndex === segments.length;
  };
};
