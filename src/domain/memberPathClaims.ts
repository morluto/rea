import { logicalPathNfc } from "./artifactIdentity.js";
import { isPortablePathSegment } from "./portablePathSegment.js";

export const MEMBER_PATH_SEGMENTS = 64;
const MEMBER_PATH_DIRECTORIES = 262_144;

export class MemberPathClaims {
  readonly #files = new Set<string>();
  readonly #directories = new Map<string, string>();

  constructor(private readonly maxDirectories = MEMBER_PATH_DIRECTORIES) {}

  claim(name: string): string | undefined {
    const path = logicalPathNfc(name);
    const segments = path.split("/", MEMBER_PATH_SEGMENTS + 1);
    if (
      segments.length > MEMBER_PATH_SEGMENTS ||
      !segments.every(isPortablePathSegment)
    )
      return undefined;
    const key = logicalPathNfc(path.toLowerCase());
    if (this.#files.has(key) || this.#directories.has(key)) return undefined;
    const missing: string[] = [];
    let directories = segments.length - 1;
    for (
      let end = key.lastIndexOf("/");
      end > 0;
      end = key.lastIndexOf("/", end - 1)
    ) {
      const directory = key.slice(0, end);
      const spelling = this.#directories.get(directory);
      if (spelling !== undefined) {
        segments.splice(0, directories, ...spelling.split("/"));
        break;
      }
      if (this.#files.has(directory)) return undefined;
      missing.push(directory);
      directories--;
    }
    if (missing.length > this.maxDirectories - this.#directories.size)
      return undefined;
    const claimed = segments.join("/");
    let end = claimed.length;
    for (const directory of missing) {
      end = claimed.lastIndexOf("/", end - 1);
      this.#directories.set(directory, claimed.slice(0, end));
    }
    this.#files.add(key);
    return claimed;
  }

  unusedDirectory(): string {
    let name = "unnamed";
    for (
      let suffix = 2;
      this.#files.has(name) || this.#directories.has(name);
      suffix++
    )
      name = `unnamed-${String(suffix)}`;
    return name;
  }
}
