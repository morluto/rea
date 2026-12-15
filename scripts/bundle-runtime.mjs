import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const runtimeEntries = {
  mcp: { main: "main.js" },
  "cli-runtime": {
    cli: "cli.js",
    cliOneShot: "cliOneShot.js",
    cliBuiltinArguments: "cliBuiltinArguments.js",
    cliResultOutput: "cli/cliResultOutput.js",
    mcpDoctor: "mcpDoctor.js",
  },
};

/**
 * Reduce filesystem resolution during CLI and MCP startup. Keep dependencies
 * external and original compiled worker entrypoints. Dynamic imports can split
 * into lazy chunks unless the same module is also statically reachable.
 */
export const bundleRuntime = async (root) => {
  const compiledRoot = resolve(root, "dist");
  // CLI, MCP, workers and updater fixtures share one release-identity owner.
  // The recorded CLI command registrars stay one replaceable build fact too.
  const recordedModules = new Set(
    ["generatedPackageMetadata.js", "recordedCliCommandRegistrations.js"].map(
      (name) => join(compiledRoot, name),
    ),
  );
  const isMetadataModule = (id) =>
    isAbsolute(id) && recordedModules.has(resolve(id));
  const { rolldown, RUNTIME_MODULE_ID } = await import("rolldown");
  const { parse } = await import("@babel/parser");
  const { imports = {} } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  for (const [directory, entries] of Object.entries(runtimeEntries)) {
    const bundle = await rolldown({
      input: Object.fromEntries(
        Object.entries(entries).map(([name, path]) => [
          name,
          join(compiledRoot, path),
        ]),
      ),
      platform: "node",
      treeshake: false,
      external: (source) =>
        isMetadataModule(source) ||
        (!source.startsWith(".") && !isAbsolute(source)),
      plugins: [
        {
          name: "preserve-compiled-module-locations",
          transform(code, id) {
            if (id === RUNTIME_MODULE_ID) return null;
            if (!code.includes("import.meta")) return null;
            const sourcePath = relative(compiledRoot, id);
            if (
              isAbsolute(sourcePath) ||
              sourcePath === ".." ||
              sourcePath.startsWith(`..${sep}`)
            )
              throw new Error(`Runtime bundle input is outside dist: ${id}`);
            // Each output directory is directly under dist. Preserve the original
            // module URL, including URL escaping, for bridges and createRequire.
            const moduleUrl = `new URL(${JSON.stringify(`../${sourcePath.split(sep).map(encodeURIComponent).join("/")}`)}, import.meta.url).href`;
            const edits = [];
            const visit = (node) => {
              if (node === null || typeof node !== "object") return;
              const isMeta = (value) =>
                value?.type === "MetaProperty" &&
                value.meta.name === "import" &&
                value.property.name === "meta";
              if (
                node.type === "CallExpression" &&
                node.callee.type === "MemberExpression" &&
                !node.callee.computed &&
                isMeta(node.callee.object) &&
                node.callee.property.name === "resolve" &&
                node.arguments.length === 1 &&
                node.arguments[0].type === "StringLiteral" &&
                Object.hasOwn(imports, node.arguments[0].value)
              )
                // Package imports resolve in the same package scope after bundling.
                return;
              if (
                node.type === "MemberExpression" &&
                !node.computed &&
                isMeta(node.object) &&
                node.property.name === "url"
              ) {
                edits.push({ start: node.start, end: node.end });
                return;
              }
              if (isMeta(node))
                throw new Error(
                  `Unsupported import.meta use in runtime bundle: ${id}`,
                );
              for (const value of Object.values(node)) {
                if (Array.isArray(value)) value.forEach(visit);
                else visit(value);
              }
            };
            visit(parse(code, { sourceType: "module" }).program);
            for (const { start, end } of edits.sort(
              (a, b) => b.start - a.start,
            ))
              code = code.slice(0, start) + moduleUrl + code.slice(end);
            return { code, map: null };
          },
        },
      ],
    });
    try {
      await bundle.write({
        dir: join(compiledRoot, directory),
        format: "esm",
        entryFileNames: "[name].js",
        chunkFileNames:
          directory === "mcp"
            ? "[name]-[hash].js"
            : (chunk) => {
                // Keep lazy facades distinguishable when source basenames repeat.
                if (typeof chunk.facadeModuleId !== "string")
                  return "[name]-[hash].js";
                const path = relative(compiledRoot, chunk.facadeModuleId);
                return `${path.replace(/\.js$/u, "").split(sep).join("__")}-[hash].js`;
              },
        paths: (id) =>
          isMetadataModule(id) ? `../${relative(compiledRoot, id)}` : id,
        minifyInternalExports: directory === "mcp",
        codeSplitting: true,
        strictExecutionOrder: true,
        minify: false,
        sourcemap: false,
      });
    } finally {
      await bundle.close();
    }
  }
};

/** Keep the dispatcher paths for builds on hosts that cannot run Rolldown. */
const writeUnbundledRuntime = async (root) => {
  const compiledRoot = resolve(root, "dist");
  await Promise.all(
    Object.values(runtimeEntries)
      .flatMap((entries) => Object.values(entries))
      .map((path) => access(join(compiledRoot, path))),
  );
  for (const [directory, entries] of Object.entries(runtimeEntries)) {
    const output = join(compiledRoot, directory);
    await mkdir(output, { recursive: true });
    for (const [name, path] of Object.entries(entries)) {
      await writeFile(
        join(output, `${name}.js`),
        `export * from ${JSON.stringify(`../${path}`)};\n`,
      );
    }
  }
};

if (
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  if (process.argv[2] === "--unbundled") await writeUnbundledRuntime(root);
  else await bundleRuntime(root);
}
