import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";

export const digest = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

const FIXTURE_SOURCES = {
  "Helper.java":
    'package dependency; public interface Helper { String read(String value); public static String label() { return "helper"; } }',
  "Suffix.java":
    'package dependency; public class Suffix { public static String label() { return "suffix"; } }',
  "Plain.java":
    'public class Plain { public static String choose(int value) { return value > 0 ? "REA_JVM_FIXTURE-positive" : "REA_JVM_FIXTURE-negative"; } }',
  "Probe.java":
    'package fixture; import dependency.Helper; import dependency.Suffix; import java.util.function.Supplier; public class Probe implements Helper { public String read(String value) { return value; } public int read(int value) { return value; } public static String choose(int value) { Supplier<String> label = () -> "REA_JVM_FIXTURE:" + Helper.label() + Suffix.label(); return value > 0 ? label.get() : new Nested().label(); } public static class Nested { public String label() { return "nested"; } } }',
  "Unselected.java":
    'package fixture; public class Unselected { public static String label() { return "UNSELECTED_FIXTURE"; } }',
};

export async function buildJvmFixture(directory, environment, commands) {
  const execute = (command, args) =>
    commands.exec(command, args, { env: environment, timeout: 60_000 });
  const tool = (name) =>
    environment.JAVA_HOME === undefined
      ? name
      : join(
          environment.JAVA_HOME,
          "bin",
          process.platform === "win32" ? `${name}.exe` : name,
        );
  let javacVersion;
  try {
    const version = await execute(tool("javac"), ["-version"]);
    javacVersion = `${version.stdout}${version.stderr}`.trim();
    await execute(tool("jar"), ["--version"]);
  } catch (cause) {
    throw new Error(
      "verify:jvm requires a full JDK: set JAVA_HOME or add javac and jar to PATH; REA does not install it",
      { cause },
    );
  }
  const source = join(directory, "source");
  const classes = join(directory, "classes");
  const dependencies = join(directory, "dependencies");
  await Promise.all([source, classes, dependencies].map((path) => mkdir(path)));
  for (const [name, text] of Object.entries(FIXTURE_SOURCES))
    await writeFile(join(source, name), `${text}\n`);
  await execute(tool("javac"), [
    "-proc:none",
    "--release",
    "17",
    "-g",
    "-d",
    dependencies,
    join(source, "Helper.java"),
    join(source, "Suffix.java"),
  ]);
  const classpath = [];
  for (const name of ["Helper", "Suffix"]) {
    const path = join(directory, `${name}.jar`);
    await execute(tool("jar"), [
      "--create",
      "--file",
      path,
      "-C",
      dependencies,
      `dependency/${name}.class`,
    ]);
    classpath.push(path);
  }
  await execute(tool("javac"), [
    "-proc:none",
    "--release",
    "17",
    "-g",
    "-classpath",
    classpath.join(delimiter),
    "-d",
    classes,
    ...["Probe.java", "Unselected.java"].map((name) => join(source, name)),
  ]);
  const compilePlain = async (root, flags) => {
    await mkdir(root);
    await execute(tool("javac"), [
      "-proc:none",
      ...flags,
      "-g",
      "-d",
      root,
      join(source, "Plain.java"),
    ]);
    return join(root, "Plain.class");
  };
  const java8Path = await compilePlain(join(directory, "legacy"), [
    "--release",
    "8",
  ]);
  const classPath = await compilePlain(join(directory, "current"), []);
  const major = async (file) => (await readFile(file)).readUInt16BE(6);
  const classVersions = {
    java8: await major(java8Path),
    java17: await major(join(classes, "fixture", "Probe.class")),
    host: await major(classPath),
  };
  assert.equal(classVersions.java8, 52);
  assert.equal(classVersions.java17, 61);
  assert.ok(classVersions.host >= 61);
  const jarPath = join(directory, "fixture.jar");
  await execute(tool("jar"), [
    "--create",
    "--file",
    jarPath,
    "-C",
    classes,
    "fixture",
  ]);
  const zipPath = join(directory, "service package.zip");
  await copyFile(jarPath, zipPath);
  const probePath = join(classes, "fixture", "Probe.class");
  const helper = join(dependencies, "dependency", "Helper.class");
  const caseFixture = await buildCaseFixture(tool, directory, execute);
  const damagedPath = await buildDamagedJar(tool, directory, execute, {
    java8Path,
    probePath,
  });
  const truncatedPath = join(directory, "truncated.jar");
  await writeFile(truncatedPath, Buffer.from("504b0304", "hex"));
  const inputs = await Promise.all(
    [
      classPath,
      java8Path,
      jarPath,
      truncatedPath,
      damagedPath,
      zipPath,
      probePath,
      helper,
      caseFixture.casePath,
      ...classpath,
    ].map(async (path) => ({
      path,
      sha256: await digest(path),
    })),
  );
  return {
    classPath,
    java8Path,
    classVersions,
    probePath,
    helper,
    jarPath,
    damagedPath,
    truncatedPath,
    zipPath,
    classpath,
    inputs,
    javacVersion,
    ...caseFixture,
  };
}

async function buildDamagedJar(
  tool,
  directory,
  execute,
  { java8Path, probePath },
) {
  const damagedPath = join(directory, "damaged.jar");
  const damagedRoot = join(directory, "damaged");
  await mkdir(join(damagedRoot, "fixture"), { recursive: true });
  await writeFile(
    join(damagedRoot, "fixture", "Probe.class"),
    (await readFile(probePath)).subarray(0, 14),
  );
  await execute(tool("jar"), [
    "--create",
    "--file",
    damagedPath,
    "-C",
    dirname(java8Path),
    basename(java8Path),
    "-C",
    damagedRoot,
    "fixture/Probe.class",
  ]);
  return damagedPath;
}

async function buildCaseFixture(tool, directory, execute) {
  const casePath = join(directory, "case.jar");
  const arguments_ = ["--create", "--file", casePath];
  for (const [name, marker] of [
    ["CaseProbe", "UPPER"],
    ["caseprobe", "LOWER"],
  ]) {
    const root = join(directory, `case-${marker}`);
    await mkdir(root);
    const source = join(root, `${name}.java`);
    await writeFile(
      source,
      `package fixture; public class ${name} { public String marker() { return "REA_JVM_FIXTURE_${marker}"; } }`,
    );
    await execute(tool("javac"), [
      "-proc:none",
      "--release",
      "17",
      "-d",
      root,
      source,
    ]);
    arguments_.push("-C", root, `fixture/${name}.class`);
  }
  await execute(tool("jar"), arguments_);
  await writeFile(join(directory, "CaseSensitivity"), "owned filesystem probe");
  let caseSensitive = false;
  try {
    await readFile(join(directory, "casesensitivity"));
  } catch (cause) {
    if (cause.code !== "ENOENT") throw cause;
    caseSensitive = true;
  }
  return { casePath, caseSensitive };
}

export function jvmScenarios(fixture) {
  const scenarios = [
    { name: "class", path: fixture.classPath, classpath: [] },
    { name: "java8", path: fixture.java8Path, classpath: [] },
    {
      name: "omitted",
      path: fixture.probePath,
      classpath: [],
      overrides: false,
    },
    {
      name: "unrelated",
      path: fixture.probePath,
      classpath: [fixture.classpath[1]],
      overrides: false,
    },
    {
      name: "interface",
      path: fixture.probePath,
      classpath: [fixture.helper],
      overrides: true,
    },
    {
      name: "jar",
      path: fixture.jarPath,
      classpath: fixture.classpath,
      overrides: true,
    },
    {
      name: "zip",
      path: fixture.zipPath,
      classpath: fixture.classpath,
      class_prefix: "fixture/Probe",
      overrides: true,
    },
    {
      name: "prefix",
      summary: true,
      path: fixture.jarPath,
      classpath: fixture.classpath,
      class_prefix: "fixture/Probe",
      overrides: true,
    },
  ];
  if (fixture.caseSensitive)
    scenarios.push({ name: "case", path: fixture.casePath, classpath: [] });
  return scenarios;
}
