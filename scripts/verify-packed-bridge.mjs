import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { AGENTENV_BRIDGE_SOURCES } from "../src/desktop/AgentEnvBridgeSources.ts";
import { GHIDRA_BRIDGE_SOURCES } from "../src/ghidra/GhidraBridgeSources.ts";

const packedHopperBridge = "package/bridge/hopper_bridge.py";
const packedCutterBridge = "package/bridge/cutter/rea_bridge.py";
const packedHexRaysBridge = "package/bridge/ida/hexrays_queries.py";
const root = fileURLToPath(new URL("../", import.meta.url));
const packedAgentEnvSources = Object.values(AGENTENV_BRIDGE_SOURCES).map(
  (url) => `package/${relative(root, fileURLToPath(url)).split(sep).join("/")}`,
);

export async function verifyPackedBridge({ tarball, packedFiles, commands }) {
  if (
    packedFiles.some(
      (path) => path.includes("__pycache__") || path.endsWith(".pyc"),
    )
  ) {
    throw new Error("package contained generated Python bytecode");
  }
  for (const path of [
    packedHopperBridge,
    packedCutterBridge,
    packedHexRaysBridge,
    ...packedAgentEnvSources,
    ...Object.values(GHIDRA_BRIDGE_SOURCES).map(
      (name) => `package/bridge/ghidra/${name}`,
    ),
  ]) {
    if (!packedFiles.includes(path)) throw new Error(`package omitted ${path}`);
  }
  // Read the packed source without extracting into the caller's leased root.
  // Only the interpreter's standard library is needed; caller-local modules
  // and site startup hooks must not replace the parser or execute here.
  await commands.exec("python3", [
    "-I",
    "-S",
    "-c",
    [
      "import ast, sys, tarfile",
      "paths = sys.argv[2:]",
      "sources = {}",
      'options = {"stream": True} if sys.version_info >= (3, 13) else {}',
      "with tarfile.open(sys.argv[1], **options) as archive:",
      "    for member in iter(archive.next, None):",
      "        if not options:",
      "            archive.members.clear()",
      "        if member.name not in paths:",
      "            continue",
      "        if not member.isfile():",
      "            sources[member.name] = None",
      "            continue",
      "        with archive.extractfile(member) as source:",
      "            sources[member.name] = source.read()",
      "del archive",
      "for path in paths:",
      "    if path not in sources:",
      "        raise KeyError(f'filename {path!r} not found')",
      "    source = sources.pop(path)",
      "    if source is None:",
      "        raise ValueError(f'{path} is not a regular file')",
      "    ast.parse(source.decode('utf-8'), filename=path)",
    ].join("\n"),
    tarball,
    packedHopperBridge,
    packedHexRaysBridge,
  ]);
}
