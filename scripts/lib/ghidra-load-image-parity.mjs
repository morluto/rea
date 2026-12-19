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

export const assertGhidraLoadImagesEqual = (actual, expected) => {
  assert.deepEqual(comparableLoadImage(actual), comparableLoadImage(expected));
};
