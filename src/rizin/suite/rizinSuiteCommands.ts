import type { RizinSuiteRequest } from "../../domain/rizin/rizinSuite.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";

export interface RizinSuiteCommand {
  readonly executable: string;
  readonly arguments: readonly string[];
}

const jsonFlag = ["-j"] as const;

export const buildRzBinCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-bin" }>,
): RizinSuiteCommand => {
  const operationFlag = {
    file_info: "-I",
    headers: "-H",
    sections: "-S",
    segments: "-SS",
    symbols: "-s",
    imports: "-i",
    exports: "-E",
    relocations: "-R",
    strings: "-z",
    classes: "-c",
    libraries: "-l",
    entrypoints: "-e",
    sub_binaries: "-A",
    version_info: "-V",
    all: "-g",
  }[request.input.operation];
  const json =
    request.input.operation === "headers" || request.input.operation === "all"
      ? []
      : jsonFlag;
  return {
    executable: "rz-bin",
    arguments: [operationFlag, ...json, absoluteCallerPath(request.input.path)],
  };
};

export const buildRzAsmCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-asm" }>,
): RizinSuiteCommand => {
  const input = request.input;
  return {
    executable: "rz-asm",
    arguments: [
      "-a",
      input.arch,
      "-b",
      String(input.bits),
      ...(input.cpu === undefined ? [] : ["-c", input.cpu]),
      ...(input.endian === "big" ? ["-e"] : []),
      ...(input.syntax === undefined ? [] : ["-s", input.syntax]),
      ...(input.address === undefined ? [] : ["-o", input.address]),
      ...(input.operation === "disassemble" ? ["-d"] : []),
      "--",
      input.input,
    ],
  };
};

export const buildRzHashCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-hash" }>,
): RizinSuiteCommand => {
  const input = request.input;
  const luhn =
    input.algorithms.length === 1 && input.algorithms[0]!.includes("luhn");
  const base = [
    "-a",
    input.algorithms.join(","),
    ...(input.operation === "block_hash"
      ? ["-B", "-b", String(input.block_size)]
      : []),
    ...jsonFlag,
  ];
  if (input.operation === "string_hash")
    return {
      executable: "rz-hash",
      arguments: [
        ...base,
        ...(luhn
          ? ["-s", input.string ?? ""]
          : ["-x", Buffer.from(input.string ?? "", "utf8").toString("hex")]),
      ],
    };
  return {
    executable: "rz-hash",
    arguments: [
      ...base,
      input.path === undefined ? "" : absoluteCallerPath(input.path),
    ],
  };
};

export const buildRzFindCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-find" }>,
): RizinSuiteCommand => {
  const input = request.input;
  if (input.operation === "magic")
    return {
      executable: "rz-find",
      arguments: ["-m", ...jsonFlag, absoluteCallerPath(input.path)],
    };
  const patternFlag = {
    string: "-s",
    wide_string: "-w",
    regex: "-e",
    hex: "-x",
  }[input.operation];
  return {
    executable: "rz-find",
    arguments: [
      ...(input.from === undefined ? [] : ["-f", input.from]),
      ...(input.to === undefined ? [] : ["-t", input.to]),
      ...(input.alignment === undefined ? [] : ["-a", String(input.alignment)]),
      patternFlag,
      input.pattern ?? "",
      ...jsonFlag,
      absoluteCallerPath(input.path),
    ],
  };
};

export const buildRzDiffCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-diff" }>,
): RizinSuiteCommand => {
  const input = request.input;
  const selectors =
    input.operation === "command"
      ? [
          "-0",
          input.command_a ?? "",
          ...(input.command_b === undefined ? [] : ["-1", input.command_b]),
        ]
      : input.operation === "graphs"
        ? [
            "-0",
            input.function_a ?? "",
            ...(input.function_b === undefined ? [] : ["-1", input.function_b]),
          ]
        : [];
  return {
    executable: "rz-diff",
    arguments: [
      "-t",
      input.operation,
      ...selectors,
      ...(input.analyze ? ["-B"] : []),
      "-C",
      ...jsonFlag,
      absoluteCallerPath(input.path_a),
      absoluteCallerPath(input.path_b),
    ],
  };
};

export const buildRzSignCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-sign" }>,
): RizinSuiteCommand => {
  const input = request.input;
  if (input.operation === "inspect_flirt")
    return {
      executable: "rz-sign",
      arguments: ["-d", absoluteCallerPath(input.path)],
    };
  return {
    executable: "rz-sign",
    arguments: [
      input.operation === "convert" ? "-c" : "-o",
      input.output_path === undefined
        ? ""
        : absoluteCallerPath(input.output_path),
      absoluteCallerPath(input.path),
    ],
  };
};

export const buildRzAxCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-ax" }>,
): RizinSuiteCommand => {
  const input = request.input;
  const literal = (value: string): string => value.replaceAll("\\", "\\\\");
  switch (input.mode) {
    case "integer":
      return {
        executable: "rz-ax",
        arguments: [
          ...(input.base === undefined ? [] : [`=${String(input.base)}`]),
          input.value ?? "",
        ],
      };
    case "raw_to_hex":
      return {
        executable: "rz-ax",
        arguments: ["-S", literal(input.value ?? "")],
      };
    case "hex_to_raw":
      return { executable: "rz-ax", arguments: ["-s", input.value ?? ""] };
    case "base64_encode":
      return {
        executable: "rz-ax",
        arguments: ["-E", literal(input.value ?? "")],
      };
    case "base64_decode":
      return { executable: "rz-ax", arguments: ["-D", input.value ?? ""] };
    case "ascii_table":
      return { executable: "rz-ax", arguments: ["-a"] };
    case "units":
      return { executable: "rz-ax", arguments: ["-u", input.value ?? ""] };
  }
};

export const buildRzGgCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-gg" }>,
): RizinSuiteCommand => {
  const input = request.input;
  const base = [
    "-a",
    input.arch,
    "-b",
    String(input.bits),
    ...(input.os === undefined ? [] : ["-k", input.os]),
    ...(input.output_format === undefined ? [] : ["-f", input.output_format]),
  ];
  return {
    executable: "rz-gg",
    arguments:
      input.hex === undefined
        ? [
            ...base,
            input.assembly_path === undefined
              ? ""
              : absoluteCallerPath(input.assembly_path),
          ]
        : [...base, "-B", input.hex],
  };
};

export const buildRzRunCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-run" }>,
): RizinSuiteCommand => {
  const argumentDirectives = request.input.arguments.map(
    (argument, index) =>
      `arg${index + 1}=${
        argument.length === 0
          ? '""'
          : `:${Buffer.from(argument, "utf8").toString("hex")}`
      }`,
  );
  return {
    executable: "rz-run",
    arguments: [
      ...(request.input.program === undefined
        ? []
        : [`program=${request.input.program}`]),
      ...request.input.directives,
      ...argumentDirectives,
    ],
  };
};

export const buildRzArCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rz-ar" }>,
): RizinSuiteCommand =>
  request.input.operation === "list"
    ? {
        executable: "rz-ar",
        arguments: [
          "-l",
          absoluteCallerPath(request.input.path),
          ...request.input.members,
        ],
      }
    : {
        executable: "rz-ar",
        arguments: [
          "-o",
          absoluteCallerPath(request.input.output_dir ?? ""),
          absoluteCallerPath(request.input.path),
          ...request.input.members,
        ],
      };

const rizinInspectCommand = {
  file_info: "ij",
  sections: "iSj",
  segments: "iSSj",
  symbols: "isj",
  imports: "iij",
  exports: "iEj",
  relocations: "irj",
  strings: "izj",
  classes: "icj",
  libraries: "ilj",
  entrypoints: "iej",
  hashes: "iTj",
} as const;

export const buildRizinInspectCommand = (
  request: Extract<RizinSuiteRequest, { tool: "rizin" }>,
): RizinSuiteCommand => ({
  executable: "rizin",
  arguments: [
    "-N",
    "-q",
    "-e",
    "scr.color=0",
    "-c",
    rizinInspectCommand[request.input.operation],
    "-c",
    "q",
    absoluteCallerPath(request.input.path),
  ],
});

export const buildRizinSuiteCommand = (
  request: RizinSuiteRequest,
): RizinSuiteCommand => {
  switch (request.tool) {
    case "rz-bin":
      return buildRzBinCommand(request);
    case "rz-asm":
      return buildRzAsmCommand(request);
    case "rz-hash":
      return buildRzHashCommand(request);
    case "rz-find":
      return buildRzFindCommand(request);
    case "rz-diff":
      return buildRzDiffCommand(request);
    case "rz-sign":
      return buildRzSignCommand(request);
    case "rz-ax":
      return buildRzAxCommand(request);
    case "rz-gg":
      return buildRzGgCommand(request);
    case "rz-run":
      return buildRzRunCommand(request);
    case "rz-ar":
      return buildRzArCommand(request);
    case "rizin":
      return buildRizinInspectCommand(request);
    case "rizin-function":
      return {
        executable: "rizin",
        arguments: [
          "-N",
          "-q",
          "-e",
          "scr.color=0",
          "-c",
          "aaa",
          "-c",
          `s ${request.input.function}`,
          "-c",
          "afij",
          "-c",
          "pdfj",
          "-c",
          "axtj",
          "-c",
          "axfj",
          "-c",
          "q",
          absoluteCallerPath(request.input.path),
        ],
      };
  }
};
