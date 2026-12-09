/** @param {string} marker */
export const sourceMapFixture = (marker) =>
  Buffer.from(
    JSON.stringify({
      version: 3,
      file: "app.js",
      sources: ["app.js"],
      names: [],
      mappings: "",
      sourcesContent: [`export const secret = "${marker}";\n`],
    }),
  );
