import { parse } from "@babel/parser";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const bundleRuntime = async (root) => {
  const compiledRoot = resolve(root, "dist");
  const recordedModules = new Set(
    ["generatedPackageMetadata.js", "recordedCliCommandRegistrations.js"].map(
      (name) => join(compiledRoot, name),
    ),
  );
  const isMetadataModule = (id) =>
    isAbsolute(id) && recordedModules.has(resolve(id));
  const { rolldown, RUNTIME_MODULE_ID } = await import("rolldown");
  const { imports = {} } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const mcpTransforms = new Map();
  for (const [directory, entries] of [
    ["mcp", { main: "main.js" }],
    [
      "cli-runtime",
      {
        cli: "cli.js",
        cliOneShot: "cliOneShot.js",
        cliBuiltinArguments: "cliBuiltinArguments.js",
        cliResources: "cli/cliResources.js",
        cliResultOutput: "cli/cliResultOutput.js",
        mcpDoctor: "mcpDoctor.js",
      },
    ],
  ]) {
    const bundle = await rolldown({
      input: Object.fromEntries(
        Object.entries(entries).map(([name, path]) => [
          name,
          join(compiledRoot, path),
        ]),
      ),
      platform: "node",
      treeshake: directory === "mcp",
      external:
        sep === "/"
          ? [/^(?:$|[^./\0])/u, ...recordedModules]
          : (source) =>
              isMetadataModule(source) ||
              (!source.startsWith(".") && !isAbsolute(source)),
      plugins: [
        {
          name: "preserve-compiled-module-locations",
          transform: {
            filter: { code: /import\.meta/ },
            handler(source, id) {
              if (id === RUNTIME_MODULE_ID) return null;
              const cached = mcpTransforms.get(id);
              if (cached?.source === source)
                return { code: cached.code, map: null };
              const sourcePath = relative(compiledRoot, id);
              if (
                isAbsolute(sourcePath) ||
                sourcePath === ".." ||
                sourcePath.startsWith(`..${sep}`)
              )
                throw new Error(`Runtime bundle input is outside dist: ${id}`);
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
              visit(parse(source, { sourceType: "module" }).program);
              let code = source;
              for (const { start, end } of edits.sort(
                (a, b) => b.start - a.start,
              ))
                code = code.slice(0, start) + moduleUrl + code.slice(end);
              if (directory === "mcp") mcpTransforms.set(id, { source, code });
              return { code, map: null };
            },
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

if (
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  await bundleRuntime(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
