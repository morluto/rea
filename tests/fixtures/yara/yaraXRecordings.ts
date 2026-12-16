/**
 * Output of the real YARA-X 1.25.0 `yr` (Homebrew `yara-x`, macOS arm64),
 * recorded with the argv REA passes:
 *
 *   yr scan --output-format=ndjson --print-strings=512 --print-meta
 *     --print-tags --disable-console-logs rea:<dir>/<case>.yar <target>
 *
 * Only the recording directory is replaced, by `/snapshot`; every other byte
 * of stdout and stderr is yr's own. `exitCode` is yr's exit status.
 */
export interface YaraXRecording {
  readonly description: string;
  readonly target: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export const YARA_X_RECORDINGS = {
  matches: {
    description:
      "matches.yar on matches.bin: every meta type, tags, text, hex, regex and anonymous patterns, a rule without strings, and a compiler warning",
    target: "/snapshot/matches.bin",
    stdout:
      '{"path":"/snapshot/matches.bin","rules":[{"identifier":"Hello","meta":[["author",[109,101,32,34,113,117,111,116,101,100,34,32,92,32,98,97,99,107]],["num",-42],["big",9007199254740993],["flag",true],["nflag",false],["utf","h\u00e9llo"],["esc",[97,9,98,10,99,1,255]],["f",3.5]],"tags":["tag1","tag2"],"strings":[{"identifier":"$a","offset":0,"match":"hello"},{"identifier":"$a","offset":23,"match":"hello"},{"identifier":"$h","offset":11,"match":"\\\\x00\\\\x01\\\\xff"},{"identifier":"$r","offset":6,"match":"world"},{"identifier":"$","offset":14,"match":"anon"}]},{"identifier":"NoMeta","meta":[],"tags":[],"strings":[{"identifier":"$x","offset":19,"match":"xyz"}]},{"identifier":"NoStrings","meta":[],"tags":[],"strings":[]}]}\n',
    stderr:
      "warning[invariant_expr]: invariant boolean expression\n  --> /snapshot/matches.yar:26:42\n   |\n26 | rule Private_rule_unmatched { condition: false }\n   |                                          ----- this expression is always false\n   |\n   = note: rule `Private_rule_unmatched` is always `false`\n",
    exitCode: 0,
  },
  long: {
    description:
      "long.yar on long.bin: a 513-byte match shortened to its first 512 bytes, an exact 512-byte match, and twenty 1-byte matches",
    target: "/snapshot/long.bin",
    stdout:
      '{"path":"/snapshot/long.bin","rules":[{"identifier":"Long","meta":[],"tags":[],"strings":[{"identifier":"$l","offset":0,"match":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA ... 1 more bytes"},{"identifier":"$m","offset":514,"match":"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"},{"identifier":"$c","offset":1027,"match":"C"},{"identifier":"$c","offset":1028,"match":"C"},{"identifier":"$c","offset":1029,"match":"C"},{"identifier":"$c","offset":1030,"match":"C"},{"identifier":"$c","offset":1031,"match":"C"},{"identifier":"$c","offset":1032,"match":"C"},{"identifier":"$c","offset":1033,"match":"C"},{"identifier":"$c","offset":1034,"match":"C"},{"identifier":"$c","offset":1035,"match":"C"},{"identifier":"$c","offset":1036,"match":"C"},{"identifier":"$c","offset":1037,"match":"C"},{"identifier":"$c","offset":1038,"match":"C"},{"identifier":"$c","offset":1039,"match":"C"},{"identifier":"$c","offset":1040,"match":"C"},{"identifier":"$c","offset":1041,"match":"C"},{"identifier":"$c","offset":1042,"match":"C"},{"identifier":"$c","offset":1043,"match":"C"},{"identifier":"$c","offset":1044,"match":"C"},{"identifier":"$c","offset":1045,"match":"C"},{"identifier":"$c","offset":1046,"match":"C"}]}]}\n',
    stderr:
      'warning[slow_pattern]: slow pattern\n --> /snapshot/long.yar:1:50\n  |\n1 | rule Long { strings: $l = /A{513}/ $m = /B{512}/ $c = "C" condition: any of them }\n  |                                                  -------- this pattern may slow down the scan\n',
    exitCode: 0,
  },
  escapes: {
    description:
      "escapes.yar on escapes.bin: every escape_ascii form, and an xor pattern with xor_key and plaintext",
    target: "/snapshot/escapes.bin",
    stdout:
      '{"path":"/snapshot/escapes.bin","rules":[{"identifier":"Escapes","meta":[],"tags":[],"strings":[{"identifier":"$h","offset":0,"match":"\\\\t\\\\n\\\\r\\\\\\\\\\\\\'\\\\\\"\\\\x00\\\\x7f\\\\x80\\\\xffA"},{"identifier":"$x","offset":12,"match":"qgapgv","xor_key":2,"plaintext":"secret"}]}]}\n',
    stderr: "",
    exitCode: 0,
  },
  syntax: {
    description: "syntax.yar, an unterminated rule",
    target: "/snapshot/matches.bin",
    stdout: "",
    stderr:
      "error[E001]: syntax error\n --> /snapshot/syntax.yar:2:1\n  |\n2 |\n  | ^ expecting operator or `}`, found end of file\nerror: 1 error(s) found\n",
    exitCode: 1,
  },
  undefined: {
    description: "undefined.yar, an unknown identifier",
    target: "/snapshot/matches.bin",
    stdout: "",
    stderr:
      "error[E009]: unknown identifier `foo`\n --> /snapshot/undefined.yar:1:21\n  |\n1 | rule c { condition: foo }\n  |                     ^^^ this identifier has not been declared\nerror: 1 error(s) found\n",
    exitCode: 1,
  },
  duplicate: {
    description: "duplicate.yar, a duplicate rule after a warning",
    target: "/snapshot/matches.bin",
    stdout: "",
    stderr:
      "warning[invariant_expr]: invariant boolean expression\n --> /snapshot/duplicate.yar:1:21\n  |\n1 | rule a { condition: true }\n  |                     ---- this expression is always true\n  |\n  = note: rule `a` is always `true`\nerror[E012]: duplicate rule `a`\n --> /snapshot/duplicate.yar:2:6\n  |\n1 | rule a { condition: true }\n  |      - `a` declared here for the first time\n2 | rule a { condition: true }\n  |      ^ duplicate declaration of `a`\nerror: 1 error(s) found\n",
    exitCode: 1,
  },
  module: {
    description: "module.yar, an unknown module after a warning",
    target: "/snapshot/matches.bin",
    stdout: "",
    stderr:
      'warning[invariant_expr]: invariant boolean expression\n --> /snapshot/module.yar:2:21\n  |\n2 | rule b { condition: true }\n  |                     ---- this expression is always true\n  |\n  = note: rule `b` is always `true`\nerror[E010]: unknown module `nosuch`\n --> /snapshot/module.yar:1:1\n  |\n1 | import "nosuch"\n  | ^^^^^^^^^^^^^^^ module `nosuch` not found\nerror: 1 error(s) found\n',
    exitCode: 1,
  },
  two: {
    description: "syntax.yar and undefined.yar compiled together",
    target: "/snapshot/matches.bin",
    stdout: "",
    stderr:
      "error[E001]: syntax error\n --> /snapshot/syntax.yar:2:1\n  |\n2 |\n  | ^ expecting operator or `}`, found end of file\nerror[E009]: unknown identifier `foo`\n --> /snapshot/undefined.yar:1:21\n  |\n1 | rule c { condition: foo }\n  |                     ^^^ this identifier has not been declared\nerror: 2 error(s) found\n",
    exitCode: 1,
  },
  missing: {
    description: "a rule path that does not exist",
    target: "/snapshot/matches.bin",
    stdout: "",
    stderr:
      "error: can't open `/snapshot/missing.yar`: No such file or directory (os error 2)\n",
    exitCode: 1,
  },
  unreadable: {
    description:
      "matches.yar on a target without read permission: yr reports the scan error and exits 0",
    target: "/snapshot/noread.bin",
    stdout: "",
    stderr:
      'warning[invariant_expr]: invariant boolean expression\n  --> /snapshot/matches.yar:26:42\n   |\n26 | rule Private_rule_unmatched { condition: false }\n   |                                          ----- this expression is always false\n   |\n   = note: rule `Private_rule_unmatched` is always `false`\nerror: scanning "/snapshot/noread.bin": can not open `/snapshot/noread.bin`: Permission denied (os error 13)\n',
    exitCode: 0,
  },
} as const satisfies Record<string, YaraXRecording>;

/** The rule sources of the recordings, by case. */
export const YARA_X_RECORDED_RULES = {
  matches:
    'rule Hello : tag1 tag2 {\n  meta:\n    author = "me \\"quoted\\" \\\\ back"\n    num = -42\n    big = 9007199254740993\n    flag = true\n    nflag = false\n    utf = "h\u00e9llo"\n    esc = "a\\tb\\nc\\x01\\xff"\n    f = 3.5\n  strings:\n    $a = "hello"\n    $h = { 00 01 FF }\n    $r = /wor.d/\n    $ = "anon"\n  condition:\n    any of them\n}\nrule NoMeta {\n  strings:\n    $x = "xyz"\n  condition:\n    $x\n}\nrule NoStrings { condition: filesize > 0 }\nrule Private_rule_unmatched { condition: false }\n',
  long: 'rule Long { strings: $l = /A{513}/ $m = /B{512}/ $c = "C" condition: any of them }\n',
  escapes:
    'rule Escapes { strings: $h = { 09 0A 0D 5C 27 22 00 7F 80 FF 41 } $x = "secret" xor(1-3) condition: any of them }\n',
  syntax: "rule a { condition: true \n",
  undefined: "rule c { condition: foo }\n",
  duplicate: "rule a { condition: true }\nrule a { condition: true }\n",
  module: 'import "nosuch"\nrule b { condition: true }\n',
} as const;
