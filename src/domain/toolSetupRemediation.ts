/**
 * Plain descriptions of the external tools REA can use but does not install.
 * Setting one up is the person's decision, so a repair for a missing tool
 * starts with what it is and what setting it up installs, for the agent to
 * explain before asking.
 */
export const EXTERNAL_TOOL_ABOUT = {
  adb: "adb is Android's command-line tool for talking to phones and emulators; setting it up installs Google's Android SDK Platform-Tools.",
  agentenv:
    "agentenv-framework packages desktop apps as environments for AI agents; setting it up installs it as a uv tool.",
  apktool:
    "Apktool is an open-source tool that unpacks Android apps into their resources and code; setting it up installs Apktool, which needs Java.",
  binwalk:
    "Binwalk is an open-source tool that finds files and code inside firmware images; setting it up installs Binwalk.",
  chromium:
    "REA resolves JavaScript modules in a Chromium-based browser such as Google Chrome; setting one up installs that browser.",
  docker:
    "Docker runs programs in isolated containers, and REA builds each desktop environment inside one; setting it up installs Docker Engine.",
  gdb: "GDB is the GNU debugger, an open-source tool for inspecting programs and crash dumps; setting it up installs GDB.",
  ghidra:
    "Ghidra is an open-source reverse-engineering tool that turns compiled programs into readable code; setting it up installs Java and Ghidra.",
  hopper:
    "Hopper Disassembler is a reverse-engineering app for macOS and Linux that turns compiled programs into readable code; REA works with its free demo mode, which has the vendor's demo limits. Setting it up installs the Hopper app.",
  ida: "IDA is Hex-Rays' reverse-engineering tool that turns compiled programs into readable code; setting it up installs IDA and its MCP server.",
  jadx: "JADX is an open-source tool that turns Android apps back into readable Java code; setting it up downloads its jadx-headless-mcp JAR and needs a full Java JDK.",
  jeb: "JEB is PNF Software's reverse-engineering tool for Android apps and native code; using it needs JEB installed and running its MCP server.",
  kuna: "Kuna is an open-source decompiler, shipped as one kuna executable, that turns compiled programs into readable code; setting it up installs that executable.",
  mitmproxy:
    "mitmdump is part of mitmproxy, an open-source tool for capturing and reading web traffic; setting it up installs mitmproxy.",
  objdump:
    "objdump is an open-source GNU binutils tool that lists a program's machine code; setting it up installs binutils.",
  procps:
    "procps provides the standard ps program that lists running processes; setting it up installs a system package with sudo.",
  pwntools:
    "pwntools is an open-source Python library for working with compiled programs; setting it up installs Python packages.",
  rizin:
    "Rizin is an open-source reverse-engineering framework; setting it up installs Rizin.",
  sigrok:
    "sigrok-cli is the open-source sigrok tool that decodes logic-analyzer recordings; setting it up installs sigrok-cli and its decoders.",
  tshark:
    "TShark is the command-line part of Wireshark, the open-source network-packet analyzer; setting it up installs Wireshark's command-line tools.",
  unblob:
    "Unblob is an open-source tool that unpacks firmware images and archives; setting it up installs Unblob and its helper programs.",
  wabt: "WABT, the WebAssembly Binary Toolkit, is a set of open-source tools that check and print WebAssembly modules; setting it up installs WABT.",
  wakaru:
    "Wakaru is an open-source tool that unminifies and unbundles JavaScript; setting it up installs Wakaru.",
  xprop:
    "xprop is a small X11 tool, in the x11-utils package, that reads window details; setting it up installs a system package with sudo.",
  yara: "YARA is an open-source tool that scans files for patterns described in rules; setting it up installs YARA-X or YARA.",
} as const;

export type ExternalToolName = keyof typeof EXTERNAL_TOOL_ABOUT;

/** The sentence that keeps the install decision with the person. */
export const ASK_BEFORE_INSTALLING =
  "Explain this to the person and ask before installing it.";

/** Repair for a tool that is not set up: what it is, ask first, then the steps. */
export const toolSetupRemediation = (
  tool: ExternalToolName,
  steps: string,
): string => `${EXTERNAL_TOOL_ABOUT[tool]} ${ASK_BEFORE_INSTALLING} ${steps}`;
