import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import {
  pathExists,
  runSettledConcurrent,
} from "./lib/verify-package-core.mjs";

const installSkillsCli = async (commands, root, tool) => {
  await mkdir(tool, { recursive: true });
  for (const file of ["package.json", "package-lock.json"])
    await cp(join(root, "scripts/verify-tools/skills", file), join(tool, file));
  await commands.execNpm(
    ["ci", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: tool, timeout: 120_000 },
  );
};

async function cloneSnapshotFiles(commands, root, snapshot, paths) {
  const entries = new Set(["."]);
  for (const path of paths) {
    let entry = "./" + path;
    while (!entries.has(entry)) {
      entries.add(entry);
      entry = dirname(entry);
    }
  }
  const list = join(dirname(snapshot), "snapshot-paths");
  const bom = join(dirname(snapshot), "snapshot.bom");
  await writeFile(list, [...entries].sort().join("\n") + "\n");
  await commands.exec("/usr/bin/mkbom", ["-s", "-i", list, bom]);
  await commands.exec("/usr/bin/ditto", [
    "--clone",
    "--norsrc",
    "--noacl",
    "--noqtn",
    "--noextattr",
    "--bom",
    bom,
    root,
    snapshot,
  ]);
  const missing = [];
  const groups = Map.groupBy(paths, dirname);
  await runSettledConcurrent([...groups], 32, async ([directory, files]) => {
    const copied = new Set(await readdir(join(snapshot, directory)));
    for (const path of files) {
      if (!copied.has(basename(path))) missing.push(path);
    }
  });
  await runSettledConcurrent(missing, 32, async (path) => {
    const destination = join(snapshot, path);
    if (!(await pathExists(destination)))
      await copyFile(join(root, path), destination);
  });
}

async function copySnapshot({
  root,
  snapshot,
  consumer,
  home,
  tracked,
  commands,
}) {
  const directories = new Set();
  const filesToCopy = [];
  for (const entry of tracked) {
    const mode = entry.slice(0, 6);
    const path = entry.slice(7);
    if (mode === "160000") {
      directories.add(path);
      continue;
    }
    directories.add(dirname(path));
    filesToCopy.push(path);
  }
  await runSettledConcurrent(
    [
      consumer,
      home,
      ...Array.from(directories, (path) => join(snapshot, path)),
    ],
    32,
    (directory) => mkdir(directory, { recursive: true }),
  );
  const clones = [];
  await runSettledConcurrent(filesToCopy, 32, async (path) => {
    const source = join(root, path);
    const destination = join(snapshot, path);
    if (!(await lstat(source)).isFile())
      await cp(source, destination, { verbatimSymlinks: true });
    else if (process.platform === "darwin" && !/[\r\n\t]/u.test(path))
      clones.push(path);
    else await copyFile(source, destination);
  });
  if (clones.length > 0)
    await cloneSnapshotFiles(commands, root, snapshot, clones);
  if (await pathExists(join(snapshot, "skills")))
    throw new Error("repository skill check must run without generated skills");
}

export async function verifyRepositorySkill({ root, workspace, commands }) {
  const snapshot = join(workspace, "repository");
  const consumer = join(workspace, "skill-consumer");
  const home = join(workspace, "skill-consumer-home");
  const tracked = (
    await commands.exec(
      "git",
      ["ls-files", "--cached", "--format=%(objectmode) %(path)", "-z"],
      { cwd: root },
    )
  ).stdout
    .split("\0")
    .filter(Boolean);
  const tool = join(workspace, "skills-cli");
  await runSettledConcurrent(
    [
      () => copySnapshot({ root, snapshot, consumer, home, tracked, commands }),
      () => installSkillsCli(commands, root, tool),
    ],
    2,
    (prepare) => prepare(),
  );
  const installed = join(tool, "node_modules/skills");
  const manifest = JSON.parse(
    await readFile(join(installed, "package.json"), "utf8"),
  );
  const skillsVersion = manifest.version;
  const entry = join(installed, manifest.bin.skills);
  await commands.exec(
    process.execPath,
    [
      entry,
      "add",
      snapshot,
      "--skill",
      "reverse-engineer-anything",
      "--agent",
      "codex",
      "--yes",
    ],
    {
      cwd: consumer,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        CODEX_HOME: join(home, ".codex"),
        DO_NOT_TRACK: "1",
        SKILLS_NO_TELEMETRY: "1",
        CI: "1",
      },
      timeout: 120_000,
    },
  );
  const authoredRoot = join(
    snapshot,
    ".agents/skills/reverse-engineer-anything",
  );
  const installedSkills = join(consumer, ".agents/skills");
  const installedRoot = join(installedSkills, "reverse-engineer-anything");
  const files = await filePaths(authoredRoot);
  if (
    JSON.stringify(await readdir(installedSkills)) !==
      JSON.stringify(["reverse-engineer-anything"]) ||
    JSON.stringify(await filePaths(installedRoot)) !== JSON.stringify(files)
  )
    throw new Error(
      "Skills did not install exactly the selected public bundle",
    );
  for (const path of files) {
    const authored = await readFile(join(authoredRoot, path));
    if (!authored.equals(await readFile(join(installedRoot, path))))
      throw new Error(`Skills changed authored skill content: ${path}`);
  }
  return { skillsVersion, files };
}

async function filePaths(root) {
  return (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}
