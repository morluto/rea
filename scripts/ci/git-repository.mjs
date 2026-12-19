import { execFileSync } from "node:child_process";
import { isGitAncestor } from "./git-ancestry.mjs";

const sourcePathsByDestination = (diff) => {
  const fields = diff.split("\0");
  const changes = new Map();
  for (let i = 0; fields[i];) {
    const status = fields[i++];
    const path = fields[i++];
    const next = status.startsWith("R") ? fields[i++] : path;
    changes.set(next, status === "A" || status === "T" ? undefined : path);
  }
  return changes;
};

export const gitRepository = (cwd = process.cwd()) => {
  const maxBuffer = 512 * 1024 * 1024;
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
  const readBlobs = (revision, paths, requests) => {
    if (!paths.length) return new Map();
    const output = execFileSync(
      "git",
      ["cat-file", "--batch", "--buffer", "-z"],
      {
        cwd,
        input: requests.join("\0") + "\0",
        maxBuffer,
      },
    );
    const contents = new Map();
    let offset = 0;
    for (const path of paths) {
      const end = output.indexOf(10, offset);
      const [, type, size] = output.toString("utf8", offset, end).split(" ");
      if (type !== "blob")
        throw new Error(`Git could not read ${revision}:${path}`);
      const start = end + 1;
      contents.set(path, output.toString("utf8", start, start + Number(size)));
      offset = start + Number(size) + 1;
    }
    return contents;
  };
  return {
    mergeBase: (base, head) => git("merge-base", base, head),
    isAncestor: (ancestor, head) => isGitAncestor(ancestor, head, cwd),
    changedFiles: (base, head) =>
      git("diff", "--name-only", "--no-renames", "-z", base, head)
        .split("\0")
        .filter(Boolean),
    changedSources: (base, staged) => {
      const changes = sourcePathsByDestination(
        git(
          "diff",
          "--name-status",
          "-z",
          "--find-renames",
          "--diff-filter=AMRT",
          ...(staged ? ["--cached"] : []),
          "--end-of-options",
          base,
          "--",
        ),
      );
      if (!staged) {
        for (const path of git(
          "ls-files",
          "-z",
          "--others",
          "--exclude-standard",
        ).split("\0"))
          if (path) changes.set(path, undefined);
      }
      return changes;
    },
    readFile: (revision, path) => git("show", `${revision}:${path}`),
    listFiles: (revision, directories) =>
      git("ls-tree", "-r", "-z", "--name-only", revision, "--", ...directories)
        .split("\0")
        .filter(Boolean),
    readIndex: (paths) =>
      readBlobs(
        "index",
        paths,
        paths.map((path) => `:0:${path}`),
      ),
    readFiles: (revision, paths) => {
      if (!paths.length) return new Map();
      const objects = new Map();
      const smallSnapshot =
        paths.length <= 32 && /^[0-9a-f]{40}$/iu.test(revision);
      if (!smallSnapshot) {
        const tree = execFileSync("git", ["ls-tree", "-rz", revision], {
          cwd,
          encoding: "utf8",
          maxBuffer,
        });
        for (const entry of tree.split("\0")) {
          if (!entry || entry.includes("\uFFFD")) continue;
          const tab = entry.indexOf("\t");
          const [, , oid] = entry.slice(0, tab).split(" ");
          objects.set(entry.slice(tab + 1), oid);
        }
      }
      const requests = paths.map(
        (path) => objects.get(path) ?? `${revision}:${path}`,
      );
      return readBlobs(revision, paths, requests);
    },
  };
};
