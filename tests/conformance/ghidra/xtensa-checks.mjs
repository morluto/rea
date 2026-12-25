import assert from "node:assert/strict";

import { FIXTURE_TOOLS, fixtureCommand } from "./fixture-toolchain.mjs";

export const XTENSA_LANGUAGE = "Xtensa:LE:32:default";
export const XTENSA_COMPILER_SPEC = "default";

const field = (text, expression, label) => {
  const matches = [...text.matchAll(expression)];
  assert.equal(matches.length, 1, `Missing or ambiguous readelf ${label}`);
  return matches[0][1].trim();
};

export function parseXtensaReadelf(text, names) {
  assert.equal(field(text, /^\s*Class:\s*(.+)$/gmu, "class"), "ELF32");
  const byteOrder = field(
    text,
    /^\s*Data:.*?,\s*(little|big) endian\s*$/gmu,
    "byte order",
  );
  assert.match(field(text, /^\s*Type:\s*(.+)$/gmu, "type"), /^EXEC\b/u);
  assert.match(field(text, /^\s*Machine:\s*(.+)$/gmu, "machine"), /Xtensa/u);
  const flags = Number(field(text, /^\s*Flags:\s*(0x[\da-f]+)/gmu, "flags"));
  const symbols = {};
  for (const name of names) {
    const value = field(
      text,
      new RegExp(
        `^\\s*\\d+:\\s+([\\da-f]+)\\s+\\d+\\s+(?:FUNC|OBJECT)\\s+GLOBAL\\s+\\S+\\s+\\d+\\s+${name}\\s*$`,
        "gmu",
      ),
      `symbol ${name}`,
    );
    symbols[name] = `0x${BigInt(`0x${value}`).toString(16)}`;
  }
  const note = field(
    text,
    /^\s*Xtensa_Info\s+0x[\da-f]+\s+.*?description data:\s*((?:[\da-f]{2}\s*)+)$/gmsu,
    "Xtensa_Info note",
  );
  const descriptor = Buffer.from(note.replaceAll(/\s+/gu, ""), "hex")
    .toString("latin1")
    .replace(/\0+$/u, "");
  const lines = descriptor.split("\n");
  const abiLine = lines.find((line) => line.startsWith("ABI="));
  assert.ok(abiLine, "Xtensa_Info note declares no ABI");
  assert.ok(
    ["ABI=0", "ABI=1"].includes(abiLine),
    `Xtensa_Info note declares ${abiLine}, which binutils does not define`,
  );
  const literalsLine = lines.find((line) =>
    line.startsWith("USE_ABSOLUTE_LITERALS="),
  );
  assert.ok(literalsLine, "Xtensa_Info note declares no USE_ABSOLUTE_LITERALS");
  return {
    xtensa: {
      elfClass: 32,
      byteOrder,
      type: 2,
      flags,
      abi: {
        status: "declared",
        abi: abiLine === "ABI=0" ? "windowed" : "call0",
      },
      literals: {
        status: "declared",
        literals:
          literalsLine === "USE_ABSOLUTE_LITERALS=0"
            ? "pc-relative"
            : "absolute",
      },
    },
    symbols,
    descriptor,
  };
}

export async function inspectXtensaReadelf(path, names, commands) {
  const command = fixtureCommand(FIXTURE_TOOLS.xtensaReadelf);
  const options = {
    env: { ...process.env, LC_ALL: "C" },
    timeout: 10000,
    maxBuffer: 1024 * 1024,
  };
  const version = await commands.exec(command, ["--version"], options);
  assert.match(
    version.stdout,
    /\b(?:GNU readelf|LLVM)\b/u,
    "This lane requires GNU or LLVM readelf",
  );
  const result = await commands.exec(
    command,
    ["-h", "-s", "-n", "-W", path],
    options,
  );
  assert.equal(result.stderr.trim(), "", "Unexpected readelf diagnostics");
  return {
    ...parseXtensaReadelf(result.stdout, names),
    command,
    version: version.stdout.split("\n")[0].trim(),
  };
}

export function assertXtensaFixtureInstructions(instructions, addresses) {
  const at = (name) => instructions[name];
  for (const [name, mnemonic, bytes] of [
    ["entry", "entry", "364100"],
    ["l32r", "l32r", "a1feff"],
    ["call8", "call8", "a50000"],
    ["retw", "retw.n", "1df0"],
  ]) {
    assert.equal(at(name).status, "decoded", `${name} was not decoded`);
    assert.equal(at(name).architecture, XTENSA_LANGUAGE);
    assert.equal(at(name).mnemonic?.toLowerCase(), mnemonic);
    assert.equal(at(name).bytes, bytes);
  }
  assert.equal(at("call8").flow.kind, "call");
  assert.deepEqual(
    at("call8").flow.direct_destinations.map((value) => BigInt(value)),
    [BigInt(addresses.leaf)],
    "call8 does not target the leaf",
  );
  assert.equal(at("retw").flow.kind, "return");
  assert.ok(
    at("l32r").references.some(
      (reference) =>
        BigInt(reference.target_address) === BigInt(addresses.literal),
    ),
    `l32r has no reference to its literal: ${JSON.stringify(at("l32r").references)}`,
  );
}

const RETURN = /^return\b(.*)$/su;
const ASSIGNMENT = /^(\w+)\s*=(?!=)(.*)$/su;
const CAST =
  /^\(\s*(?:(?:un)?signed\s+)?(?:int|uint|long|ulong|undefined4|dword|u?int32_t)\s*\)\s*(?=[\w(])/u;
const INTEGER = /^(0x[\da-f]+|\d+)[lu]*$/iu;

const closingParenthesis = (text, open) => {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
};

const topLevel = (text, separator) => {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") depth -= 1;
    else if (depth === 0 && text[index] === separator) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
};

const operand = (text) => {
  const value = text.trim();
  const cast = CAST.exec(value);
  if (cast !== null) return operand(value.slice(cast[0].length));
  if (
    value.startsWith("(") &&
    closingParenthesis(value, 0) === value.length - 1
  )
    return operand(value.slice(1, -1));
  const integer = INTEGER.exec(value);
  return integer === null ? value : BigInt(integer[1]);
};

const expression = (text) => {
  const value = typeof text === "bigint" ? text : operand(text);
  if (typeof value !== "string") return { value };
  for (const operator of ["^", "+", "*"]) {
    const parts = topLevel(value, operator);
    if (parts.length === 1) continue;
    if (parts.some((part) => part.trim() === "")) return undefined;
    const operands = parts.map(expression);
    if (operands.some((part) => part === undefined)) return undefined;
    return { value, operator, operands };
  }
  return { value };
};

const expressionOperands = (parsed, operator) =>
  parsed.operator === operator
    ? parsed.operands.flatMap((part) => expressionOperands(part, operator))
    : [parsed.value];

const computes = (text, expected) => {
  if (!Array.isArray(expected))
    return (typeof text === "bigint" ? text : operand(text)) === expected;
  const parsed = expression(text);
  const [operator, left, right] = expected;
  if (parsed?.operator !== operator) return false;
  const parts = expressionOperands(parsed, operator);
  return (
    parts.length === 2 &&
    ((computes(parts[0], left) && computes(parts[1], right)) ||
      (computes(parts[0], right) && computes(parts[1], left)))
  );
};

const CONTROL_FLOW =
  /^(?:[A-Za-z_]\w*\s*:(?!:)|(?:goto|if|else|while|for|do|switch|case|default|break|continue)\b)/u;

const decompiledFunction = (code, name) => {
  const match = new RegExp(
    `\\b${name}\\s*\\(([^)]*)\\)\\s*\\{([^{}]*)\\}`,
    "u",
  ).exec(code.replaceAll(/\/\*[^]*?\*\//gu, " "));
  assert.ok(match, `${name} is not one straight-line function: ${code}`);
  const statements = match[2]
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
  assert.ok(
    statements.every((statement) => !CONTROL_FLOW.test(statement)),
    `${name} is not one straight-line function: ${code}`,
  );
  assert.ok(
    statements.filter((statement) => RETURN.test(statement)).length === 1 &&
      RETURN.test(statements.at(-1) ?? ""),
    `${name} must end in its only return statement: ${code}`,
  );
  return {
    parameters: match[1]
      .split(",")
      .map((parameter) => /(\w+)\s*$/u.exec(parameter)?.[1])
      .filter((parameter) => parameter !== undefined && parameter !== "void"),
    statements,
  };
};

const isDeclaration = (statement) =>
  /^(?!(?:return|goto)\b)[A-Za-z_]\w*(?:\s+[A-Za-z_]\w*)*\s+\**[A-Za-z_]\w*(?:\[\d*\])?$/u.test(
    statement,
  );

const bodyStatements = (statements) =>
  statements.filter((statement) => !isDeclaration(statement));

const returnedExpression = (code, name) => {
  const { parameters, statements } = decompiledFunction(code, name);
  const body = bodyStatements(statements);
  const returned = body.length === 1 ? RETURN.exec(body[0]) : null;
  assert.ok(
    returned !== null,
    `${name} must hold only its return statement: ${code}`,
  );
  return { parameters, expression: returned[1] };
};

const returnsResult = (statements, index, call) => {
  const direct = RETURN.exec(statements[index]);
  if (direct !== null) return operand(direct[1]) === call;
  const assignment = ASSIGNMENT.exec(statements[index]);
  if (assignment === null || operand(assignment[2]) !== call) return false;
  const [following] = bodyStatements(statements.slice(index + 1));
  const returned = following === undefined ? null : RETURN.exec(following);
  return returned !== null && operand(returned[1]) === assignment[1];
};

const display = (value) =>
  typeof value === "bigint" ? `0x${value.toString(16)}` : value;

const assertReturnedCall = (code, { caller, callee, args }) => {
  const { statements } = decompiledFunction(code, caller);
  const calls = statements.flatMap((statement, index) =>
    [...statement.matchAll(new RegExp(`\\b${callee}\\s*\\(`, "gu"))].map(
      (match) => ({
        index,
        start: match.index,
        open: match.index + match[0].length - 1,
      }),
    ),
  );
  assert.equal(calls.length, 1, `${caller} must call ${callee} once: ${code}`);
  const [{ index, start, open }] = calls;
  assert.ok(
    bodyStatements(statements.slice(0, index)).every((statement) =>
      /^memw\s*\(\s*\)$/u.test(statement),
    ),
    `${caller} must not change inputs or call other functions before ${callee}: ${code}`,
  );
  const statement = statements[index];
  const close = closingParenthesis(statement, open);
  assert.notEqual(close, -1, `${caller} has an unbalanced call: ${code}`);
  const list = statement.slice(open + 1, close);
  assert.deepEqual(
    list.trim() === "" ? [] : topLevel(list, ",").map(operand),
    args,
    `${caller} must pass ${args.map(display).join(", ")} to ${callee}: ${code}`,
  );
  assert.ok(
    returnsResult(statements, index, statement.slice(start, close + 1)),
    `${caller} must return the ${callee} result: ${code}`,
  );
};

export function assertXtensaFixturePseudocode(entry, leaf, values) {
  const callee = returnedExpression(leaf, "rea_xtensa_leaf");
  assert.ok(
    computes(callee.expression, [
      "+",
      callee.parameters[0],
      BigInt(values.addend),
    ]),
    `rea_xtensa_leaf must return its argument plus ${values.addend}: ${leaf}`,
  );
  assertReturnedCall(entry, {
    caller: "rea_xtensa_entry",
    callee: "rea_xtensa_leaf",
    args: [BigInt(values.literal)],
  });
}

export function assertXtensaCFixturePseudocode(entry, scale, values) {
  const callee = returnedExpression(scale, "rea_xtensa_c_scale");
  const [value, factor] = callee.parameters;
  assert.ok(
    computes(callee.expression, [
      "+",
      ["*", value, factor],
      BigInt(values.constant),
    ]),
    `rea_xtensa_c_scale must return value * factor + ${display(BigInt(values.constant))}: ${scale}`,
  );
  assertReturnedCall(entry, {
    caller: "rea_xtensa_c_entry",
    callee: "rea_xtensa_c_scale",
    args: [values.global, BigInt(values.factor)],
  });
}

export function assertXtensaCall0FixtureInstructions(instructions, addresses) {
  const at = (name) => instructions[name];
  for (const [name, mnemonic, bytes] of [
    ["l32r", "l32r", "21fcff"],
    ["call0", "call0", "c50000"],
    ["ret", "ret.n", "0df0"],
  ]) {
    assert.equal(at(name).status, "decoded", `${name} was not decoded`);
    assert.equal(at(name).architecture, XTENSA_LANGUAGE);
    assert.equal(at(name).mnemonic?.toLowerCase(), mnemonic);
    assert.equal(at(name).bytes, bytes);
  }
  assert.equal(at("call0").flow.kind, "call");
  assert.deepEqual(
    at("call0").flow.direct_destinations.map((value) => BigInt(value)),
    [BigInt(addresses.leaf)],
    "call0 does not target the leaf",
  );
  assert.equal(at("ret").flow.kind, "return");
  assert.equal(at("callx0").status, "decoded", "callx0 was not decoded");
  assert.equal(at("callx0").mnemonic?.toLowerCase(), "callx0");
  assert.equal(at("callx0").bytes, "c00300");
  assert.equal(at("callx0").flow.kind, "call");
  assert.ok(
    at("l32r").references.some(
      (reference) =>
        BigInt(reference.target_address) === BigInt(addresses.literal),
    ),
    `l32r has no reference to its literal: ${JSON.stringify(at("l32r").references)}`,
  );
}

const chain = (text, operator) => {
  const parsed = expression(text);
  return parsed === undefined ? [] : expressionOperands(parsed, operator);
};

const sameOperands = (left, right) => {
  const remaining = [...right];
  for (const value of left) {
    const index = remaining.findIndex((candidate) => candidate === value);
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return remaining.length === 0;
};

const singleCall = (code, caller, callee) => {
  const { parameters, statements } = decompiledFunction(code, caller);
  const calls = statements.flatMap((statement, index) =>
    [...statement.matchAll(new RegExp(`\\b${callee}\\s*\\(`, "gu"))].map(
      (match) => ({
        index,
        start: match.index,
        open: match.index + match[0].length - 1,
      }),
    ),
  );
  assert.equal(calls.length, 1, `${caller} must call ${callee} once: ${code}`);
  const [{ index, start, open }] = calls;
  const statement = statements[index];
  const close = closingParenthesis(statement, open);
  assert.notEqual(close, -1, `${caller} has an unbalanced call: ${code}`);
  const text = statement.slice(start, close + 1);
  const list = statement.slice(open + 1, close);
  const assignment = ASSIGNMENT.exec(statement);
  return {
    parameters,
    statements,
    index,
    args: list.trim() === "" ? [] : topLevel(list, ",").map(operand),
    result:
      assignment !== null && operand(assignment[2]) === text
        ? assignment[1]
        : text,
  };
};

const returnedAfterCall = (call, code, name) => {
  const own = RETURN.exec(call.statements[call.index]);
  const after = bodyStatements(call.statements.slice(call.index + 1));
  const value =
    own !== null
      ? after.length === 0
        ? own
        : null
      : after.length === 1
        ? RETURN.exec(after[0])
        : null;
  assert.ok(
    value !== null,
    `${name} must return right after its call: ${code}`,
  );
  return value[1];
};

const keptValue = (code, caller, call, kept) => {
  const [parameter] = call.parameters;
  const before = call.statements
    .slice(0, call.index)
    .filter((statement) => !isDeclaration(statement));
  const sum = chain(returnedAfterCall(call, code, caller), "+");
  if (before.length === 0 && sameOperands(sum, [call.result, parameter, kept]))
    return "folded";
  const assignment = before.length === 1 ? ASSIGNMENT.exec(before[0]) : null;
  if (
    assignment !== null &&
    sameOperands(chain(assignment[2], "+"), [parameter, kept]) &&
    sameOperands(sum, [call.result, assignment[1]])
  )
    return "before-call";
  throw new assert.AssertionError({
    message: `${caller} must return its call's result plus its argument plus ${String(kept)}: ${code}`,
  });
};

export function xtensaCall0KeptValue(entry, values) {
  const name = "rea_xtensa_call0_entry";
  const call = singleCall(entry, name, "rea_xtensa_call0_leaf");
  assert.deepEqual(
    call.args,
    [BigInt(values.literal)],
    `${name} must pass ${display(BigInt(values.literal))} to rea_xtensa_call0_leaf: ${entry}`,
  );
  return keptValue(entry, name, call, BigInt(values.kept));
}

export function xtensaCall0RomKeptValue(code, values) {
  const name = "rea_xtensa_call0_rom_caller";
  const { parameters, statements } = decompiledFunction(code, name);
  const target = new RegExp(
    `(?:(?<![\\da-f])${values.rom.toString(16)}(?![\\da-f])|\\brea_xtensa_call0_rom_address\\b)[^;]*\\)\\s*\\(`,
    "iu",
  );
  const indices = statements.flatMap((statement, index) =>
    target.test(statement) ? [index] : [],
  );
  assert.equal(
    indices.length,
    1,
    `${name} must call ${display(BigInt(values.rom))} once: ${code}`,
  );
  const [index] = indices;
  const assignment = ASSIGNMENT.exec(statements[index]);
  assert.ok(assignment, `${name} must assign the call's result: ${code}`);
  return keptValue(
    code,
    name,
    { parameters, statements, index, result: assignment[1] },
    BigInt(values.kept),
  );
}

export function assertXtensaCall0FixturePseudocode(entry, leaf, values) {
  const callee = returnedExpression(leaf, "rea_xtensa_call0_leaf");
  assert.ok(
    sameOperands(chain(callee.expression, "+"), [
      callee.parameters[0],
      BigInt(values.addend),
    ]),
    `rea_xtensa_call0_leaf must return its argument plus ${values.addend}: ${leaf}`,
  );
  assert.equal(
    xtensaCall0KeptValue(entry, values),
    "folded",
    `rea_xtensa_call0_entry must keep a12 across call0: ${entry}`,
  );
}

const xorOf = (text, parameter, mask) =>
  sameOperands(chain(text, "^"), [parameter, mask]);

export function assertXtensaCall0CFixturePseudocode(entry, scale, values) {
  const callee = returnedExpression(scale, "rea_xtensa_call0_c_scale");
  assert.ok(
    sameOperands(chain(callee.expression, "+"), [
      ...callee.parameters,
      BigInt(values.constant),
    ]),
    `rea_xtensa_call0_c_scale must return value + factor + ${display(BigInt(values.constant))}: ${scale}`,
  );
  const name = "rea_xtensa_call0_c_entry";
  const call = singleCall(entry, name, "rea_xtensa_call0_c_scale");
  const [parameter] = call.parameters;
  assert.notEqual(
    call.result,
    parameter,
    `${name} must preserve its input while assigning the call result: ${entry}`,
  );
  const mask = BigInt(values.mask);
  assert.ok(
    call.args.length === 2 &&
      typeof call.args[0] === "string" &&
      xorOf(call.args[0], parameter, mask) &&
      call.args[1] === BigInt(values.factor),
    `${name} must pass ${parameter} ^ ${display(mask)} and ${values.factor} to rea_xtensa_call0_c_scale: ${entry}`,
  );
  assert.deepEqual(
    call.statements
      .slice(0, call.index)
      .filter((statement) => !isDeclaration(statement)),
    [],
    `${name} must keep the callee-saved value across call0: ${entry}`,
  );
  const sum = chain(returnedAfterCall(call, entry, name), "+");
  assert.ok(
    sum.length === 2 &&
      sum.includes(call.result) &&
      sum.some(
        (term) =>
          typeof term === "string" &&
          term !== call.result &&
          xorOf(term, parameter, mask),
      ),
    `${name} must return the result plus ${parameter} ^ ${display(mask)}: ${entry}`,
  );
}
