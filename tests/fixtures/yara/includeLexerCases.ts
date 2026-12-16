/**
 * Rule sources with the include paths libyara actually asked to open, recorded
 * with yara-python 4.5.4 (libyara 4.5.4) through `yara.compile(source=...,
 * include_callback=...)`: the callback runs when the lexer starts a
 * directive, so `opened` is yara's own answer, not the scanner's. Paths
 * named `s*.yar` are sentinels after the case, showing yara lexed past it;
 * `n*.yar` must never be opened; `t*.yar` must be.
 */
export const YARA_INCLUDE_LEXER_CASES: readonly {
  readonly name: string;
  readonly text: string;
  readonly opened: readonly string[];
}[] = [
  {
    name: "top-level",
    text: 'include "t1.yar"\nrule A { condition: true }\n',
    opened: ["t1.yar"],
  },
  {
    name: "rule-body",
    text: 'rule A { condition: true or include "t2.yar" true }\n',
    opened: ["t2.yar"],
  },
  {
    name: "after-dot",
    text: 'import "pe"\nrule A { condition: pe.include "t3.yar" }\n',
    opened: ["t3.yar"],
  },
  {
    name: "after-paren",
    text: 'rule A { condition: (include "t4.yar" true) }\n',
    opened: ["t4.yar"],
  },
  {
    name: "tab-separated",
    text: 'include\t\t"t5.yar"\nrule A { condition: true }\n',
    opened: ["t5.yar"],
  },
  {
    name: "line-comment",
    text: '// include "n1.yar"\nrule A { condition: true }\ninclude "s1.yar"\n',
    opened: ["s1.yar"],
  },
  {
    name: "block-comment",
    text: '/* include "n2.yar"\n include "n3.yar" */\nrule A { condition: true }\ninclude "s2.yar"\n',
    opened: ["s2.yar"],
  },
  {
    name: "text-string",
    text: 'rule A { strings: $a = "include \\"n4.yar\\"" condition: $a }\ninclude "s3.yar"\n',
    opened: ["s3.yar"],
  },
  {
    name: "regex",
    text: 'rule A { strings: $a = /include "n5.yar"/ condition: $a }\ninclude "s4.yar"\n',
    opened: ["s4.yar"],
  },
  {
    name: "regex-escaped-slash",
    text: 'rule A { strings: $a = /a\\/include "n6.yar"/is condition: $a }\ninclude "s5.yar"\n',
    opened: ["s5.yar"],
  },
  {
    name: "hex-comment",
    text: 'rule A { strings: $a = { 4D 5A /* include "n7.yar" */ } condition: $a }\ninclude "s6.yar"\n',
    opened: ["s6.yar"],
  },
  {
    name: "string-identifier",
    text: 'rule A { strings: $include = "a" condition: $include }\ninclude "s7.yar"\n',
    opened: ["s7.yar"],
  },
  {
    name: "longer-identifier",
    text: 'rule A { condition: true }\nrule xinclude { condition: true }\ninclude "s8.yar"\n',
    opened: ["s8.yar"],
  },
  {
    name: "no-space",
    text: 'rule A { strings: $a = "x" condition: $a }\ninclude"n8.yar"\n',
    opened: [],
  },
  {
    name: "newline-before-quote",
    text: 'rule A { condition: true }\ninclude\n"n9.yar"\n',
    opened: [],
  },
  {
    name: "after-hex-number",
    text: 'rule A { condition: 0xABinclude "t6.yar" == 171 }\n',
    opened: ["t6.yar"],
  },
  {
    name: "after-octal-number",
    text: 'rule A { condition: 0o17include "t7.yar" == 15 }\n',
    opened: ["t7.yar"],
  },
  {
    name: "after-size-unit",
    text: 'rule A { condition: filesize < 5MBinclude "t8.yar" }\n',
    opened: ["t8.yar"],
  },
  {
    name: "after-decimal",
    text: 'rule A { condition: 5include "t9.yar" == 5 }\n',
    opened: ["t9.yar"],
  },
  {
    name: "after-float",
    text: 'rule A { condition: 1.5include "t10.yar" == 1.5 }\n',
    opened: ["t10.yar"],
  },
  {
    name: "zero-x-identifier",
    text: 'rule A { condition: 0xinclude "n10.yar" }\n',
    opened: [],
  },
  {
    name: "regex-flag-i",
    text: 'rule A { strings: $a = /x/include "n11.yar" condition: $a }\n',
    opened: [],
  },
  {
    name: "regex-flags-is",
    text: 'rule A { strings: $a = /x/isinclude "t11.yar" condition: $a }\n',
    opened: ["t11.yar"],
  },
  {
    name: "regex-then-space",
    text: 'rule A { strings: $a = /x/ include "t12.yar" condition: $a }\n',
    opened: ["t12.yar"],
  },
];

/**
 * Rule sources with the include paths the real YARA-X 1.25.0 `yr scan`
 * tried to open, recorded by running it in an empty directory and reading
 * each "`PATH` not found in any of the include directories" error, and
 * whether the source compiled (`yr` exited 0). `t*.yar` must be reported by
 * the scanner; `n*.yar` sit inside a string, regular expression or comment.
 */
export const YARA_X_INCLUDE_LEXER_CASES: readonly {
  readonly name: string;
  readonly text: string;
  readonly opened: readonly string[];
  readonly compiles: boolean;
}[] = [
  {
    name: "top-level",
    text: 'include "t1.yar"\nrule A { condition: true }\n',
    opened: ["t1.yar"],
    compiles: false,
  },
  {
    name: "no-space",
    text: 'rule A { condition: true }\ninclude"t2.yar"\n',
    opened: ["t2.yar"],
    compiles: false,
  },
  {
    name: "newline-before-quote",
    text: 'rule A { condition: true }\ninclude\n"t3.yar"\n',
    opened: ["t3.yar"],
    compiles: false,
  },
  {
    name: "crlf-before-quote",
    text: 'rule A { condition: true }\r\ninclude\r\n"t4.yar"\r\n',
    opened: ["t4.yar"],
    compiles: false,
  },
  {
    name: "block-comment-before-quote",
    text: 'include /* c */ "t5.yar"\nrule A { condition: true }\n',
    opened: ["t5.yar"],
    compiles: false,
  },
  {
    name: "line-comment-before-quote",
    text: 'include // c\n"t6.yar"\nrule A { condition: true }\n',
    opened: ["t6.yar"],
    compiles: false,
  },
  {
    name: "nbsp-before-quote",
    text: 'include "t7.yar"\nrule A { condition: true }\n',
    opened: ["t7.yar"],
    compiles: false,
  },
  {
    name: "after-rule-same-line",
    text: 'rule A { condition: true }include"t8.yar"\n',
    opened: ["t8.yar"],
    compiles: false,
  },
  {
    name: "after-multiline-string",
    text: 'rule A { meta: d = """a\nb""" condition: true } include "t9.yar"\n',
    opened: ["t9.yar"],
    compiles: false,
  },
  {
    name: "after-import",
    text: 'import "pe" include "t10.yar"\nrule A { condition: true }\n',
    opened: ["t10.yar"],
    compiles: false,
  },
  {
    name: "regex-two-modifiers",
    text: 'rule A { strings: $a = /x/is condition: $a }\ninclude "t12.yar"\n',
    opened: ["t12.yar"],
    compiles: false,
  },
  {
    name: "in-text-string",
    text: 'rule A { strings: $a = "include \\"n1.yar\\"" condition: $a }\n',
    opened: [],
    compiles: true,
  },
  {
    name: "in-multiline-string",
    text: 'rule A { meta: d = """\ninclude \\"n2.yar\\"\n""" condition: true }\n',
    opened: [],
    compiles: true,
  },
  {
    name: "in-regex",
    text: 'rule A { strings: $a = /include "n3.yar"/ condition: $a }\n',
    opened: [],
    compiles: true,
  },
  {
    name: "in-line-comment",
    text: '// include "n4.yar"\nrule A { condition: true }\n',
    opened: [],
    compiles: true,
  },
  {
    name: "in-block-comment",
    text: '/* include "n5.yar" */\nrule A { condition: true }\n',
    opened: [],
    compiles: true,
  },
  {
    name: "pattern-identifier",
    text: 'rule A { strings: $include = "a" condition: $include and #include > 0 }\n',
    opened: [],
    compiles: true,
  },
  {
    name: "longer-identifier",
    text: "rule xinclude { condition: true }\nrule include_b { condition: true }\n",
    opened: [],
    compiles: true,
  },
];

/**
 * What the same `yr scan` opened for each of {@link YARA_INCLUDE_LEXER_CASES}.
 * None of them compiles under YARA-X; `include` is a keyword there.
 */
export const YARA_X_OPENED_FOR_YARA_CASES: Readonly<
  Record<string, readonly string[]>
> = {
  "top-level": ["t1.yar"],
  "rule-body": [],
  "after-dot": [],
  "after-paren": [],
  "tab-separated": ["t5.yar"],
  "line-comment": ["s1.yar"],
  "block-comment": ["s2.yar"],
  "text-string": ["s3.yar"],
  regex: ["s4.yar"],
  "regex-escaped-slash": ["s5.yar"],
  "hex-comment": ["s6.yar"],
  "string-identifier": ["s7.yar"],
  "longer-identifier": ["s8.yar"],
  "no-space": ["n8.yar"],
  "newline-before-quote": ["n9.yar"],
  "after-hex-number": [],
  "after-octal-number": [],
  "after-size-unit": [],
  "after-decimal": [],
  "after-float": [],
  "zero-x-identifier": [],
  "regex-flag-i": [],
  "regex-flags-is": [],
  "regex-then-space": [],
};
