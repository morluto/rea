import assert from "node:assert/strict";

export function privateIdaInput(metadata, target, targetIsDatabase) {
  const path = targetIsDatabase ? metadata.idb_path : metadata.input_path;
  assert.equal(typeof path, "string");
  assert.notEqual(path, target);
  return path;
}
