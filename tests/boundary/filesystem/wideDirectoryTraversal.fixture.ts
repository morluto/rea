import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { readReferenceSource } from "../../../src/reference/ReferenceSourceReader.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  DirectoryArtifactReader,
  DirectoryArtifactTraversalLimit,
} from "../../../src/resources/DirectoryArtifactReader.js";

const traverse = async (
  root: string,
  maximumEntries: number,
  onEntry?: (path: string, controller: AbortController) => void | Promise<void>,
): Promise<{ readonly paths: string[]; readonly failure: unknown }> => {
  const reader = new DirectoryArtifactReader(root);
  const controller = new AbortController();
  const paths: string[] = [];
  try {
    for await (const entry of reader.entries(controller.signal, {
      maximumEntries,
    })) {
      paths.push(entry.path);
      const observation = onEntry?.(entry.path, controller);
      if (observation !== undefined) await observation;
    }
    return { paths, failure: undefined };
  } catch (failure: unknown) {
    return { paths, failure };
  } finally {
    await reader.close();
  }
};

const verifyChildren = (
  paths: Iterable<string>,
  children: readonly string[],
) => {
  const observed = new Set(paths);
  assert.deepEqual(
    children.filter((name) => !observed.has(name)),
    [],
  );
};

const verifyArtifactTraversal = async (
  root: string,
  children: readonly string[],
) => {
  const reason = new Error("Stop after visiting a scheduled child");
  let marker: string | undefined;
  const listed = await traverse(
    root,
    children.length + 1,
    (path, controller) => {
      if (marker === undefined) {
        // Populate the first observed child so one descent witnesses scheduling.
        marker = `${path}/probe.txt`;
        return writeFile(join(root, marker), "scheduled child");
      }
      if (path === marker) controller.abort(reason);
      return undefined;
    },
  ).finally(async () => {
    if (marker !== undefined) await rm(join(root, marker), { force: true });
  });
  assert.ok(listed.failure instanceof ArtifactReaderFailure);
  assert.equal(listed.failure.reason, "cancelled");
  assert.equal(listed.failure.cause, reason);
  assert.equal(listed.paths.length, children.length + 1);
  assert.equal(listed.paths.at(-1), marker);
  verifyChildren(listed.paths, children);

  const refused = await traverse(root, 2_000);
  assert.equal(refused.paths.length, 2_000);
  assert.ok(refused.failure instanceof DirectoryArtifactTraversalLimit);
  assert.equal(refused.failure.reason, "limit");
  assert.equal(refused.failure.examinedEntries, 2_000);
  assert.equal(refused.failure.maximumEntries, 2_000);
};

const verifyReferenceTraversal = async (
  root: string,
  children: readonly string[],
) => {
  const resources = new ArtifactResourceScope();
  try {
    const result = await readReferenceSource(root, resources);
    if (!result.ok) throw result.error;
    const { entries } = result.value;
    assert.equal(entries.length, children.length);
    assert.deepEqual(
      entries.filter(
        (entry) => entry.status !== "read" || entry.kind !== "directory",
      ),
      [],
    );
    verifyChildren(
      entries.map(({ path }) => path),
      children,
    );
  } finally {
    await resources.close();
  }
};

const [, , mode, root, count] = process.argv;
assert.ok(root);
const width = Number(count);
assert.ok(Number.isSafeInteger(width) && width > 2_000);
const children = Array.from({ length: width }, (_, index) => `d${index}`);
const pending: string[] = [];
assert.throws(
  () => pending.push(...children),
  RangeError,
  "The fixture must exceed V8's call argument capacity",
);

if (mode === "artifact") await verifyArtifactTraversal(root, children);
else {
  assert.equal(mode, "reference");
  await verifyReferenceTraversal(root, children);
}
