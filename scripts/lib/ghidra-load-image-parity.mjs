import assert from "node:assert/strict";

const comparableLoadImage = (value) => ({
  ...value,
  observations: {
    ...value.observations,
    source_files: value.observations.source_files.map(
      ({ name: _name, ...file }) => file,
    ),
  },
});

/** Compare CLI and MCP load images while ignoring session-specific snapshot names. */
export const assertGhidraLoadImagesEqual = (actual, expected) => {
  assert.deepEqual(comparableLoadImage(actual), comparableLoadImage(expected));
};
