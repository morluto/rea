import { execFileSync } from "node:child_process";
import { isGitAncestor } from "./git-ancestry.mjs";

const sourcePathsByDestination = (diff) => {
  const fields = diff.split("\0");
  const changes = new Map();
  for (let i = 0; fields[i];) {
    const [, , oldId, newId, status] = fields[i++].split(" ");
    const path = fields[i++];
    const next = status.startsWith("R") ? fields[i++] : path;
    changes.set(
      next,
      status === "A" || status === "T"
        ? { newId }
        : { oldPath: path, oldId, newId },
    );
  }
  return changes;
};

const prefetchBlobs = (cwd, paths, ...command) => {
  const lines = paths.filter((path) => !/[\r\n]/u.test(path));
  if (lines.length < 2) return;
  execFileSync("git", ["--literal-pathspecs", ...command], {
    cwd,
    input: "--\n" + lines.join("\n") + "\n",
  });
};

const regularFiles = (tree, include = () => true) => {
  const files = [];
  for (const entry of tree.split("\0")) {
    if (!entry) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!include(path)) continue;
    if (!entry.startsWith("100644 ") && !entry.startsWith("100755 ")) return;
    files.push(path);
  }
  return files;
};

export const gitRepository = (
  cwd = process.cwd(),
  { prefetch = false } = {},
) => {
  const maxBuffer = 512 * 1024 * 1024;
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer }).trimEnd();
  const listRegularFilesAtHead = (paths, include) =>
    regularFiles(
      git("--literal-pathspecs", "ls-tree", "-rz", "HEAD", "--", ...paths),
      include,
    );
  const readBlobs = (revision, paths, requests, limit = maxBuffer) => {
    if (!paths.length) return new Map();
    const output = execFileSync(
      "git",
      ["cat-file", "--batch", "--buffer", "-z"],
      {
        cwd,
        input: requests.join("\0") + "\0",
        maxBuffer: limit,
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
    gitPath: (path) =>
      git("rev-parse", "--path-format=absolute", "--git-path", path),
    mergeBase: (base, head) => git("merge-base", base, head),
    isAncestor: (ancestor, head) => isGitAncestor(ancestor, head, cwd),
    changedFiles: (base, head) =>
      git("diff", "--name-only", "--no-renames", "-z", base, head)
        .split("\0")
        .filter(Boolean),
    changedSources: (base, staged) => {
      const changes = sourcePathsByDestination(
        execFileSync(
          "git",
          [
            "diff",
            "--raw",
            "--no-abbrev",
            "-z",
            "--find-renames",
            "--diff-filter=AMRT",
            ...(staged ? ["--cached"] : []),
            "--end-of-options",
            base,
            "--",
          ],
          { cwd, encoding: "utf8", maxBuffer },
        ),
      );
      if (!staged) {
        for (const path of git(
          "ls-files",
          "-z",
          "--others",
          "--exclude-standard",
        ).split("\0"))
          if (path) changes.set(path, {});
      }
      return changes;
    },
    readFile: (revision, path) => git("show", `${revision}:${path}`),
    listRegularFilesAtHead,
    regularFilesAtHead: (paths) =>
      listRegularFilesAtHead(paths)?.length === paths.length,
    listFiles: (revision, paths) =>
      git(
        "--literal-pathspecs",
        "ls-tree",
        "-rz",
        "--name-only",
        revision,
        "--",
        ...paths,
      )
        .split("\0")
        .filter(Boolean),
    readChangedBlobs: (base, staged, pathsById) => {
      if (prefetch && staged)
        prefetchBlobs(
          cwd,
          [...pathsById.values()],
          "diff",
          "--cached",
          "--no-renames",
          "--shortstat",
          "--stdin",
          "--end-of-options",
          base,
        );
      const ids = [...pathsById.keys()];
      return readBlobs("diff", ids, ids, staged ? maxBuffer * 2 : maxBuffer);
    },
    readFiles: (revision, paths) => {
      if (!paths.length) return new Map();
      if (prefetch)
        prefetchBlobs(
          cwd,
          paths,
          "backfill",
          "--no-sparse",
          "--no-walk",
          "--children",
          revision,
          "--stdin",
        );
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
