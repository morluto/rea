import { expect, it } from "vitest";

import { readMsvcTypeName } from "./msvcTypeName.js";

it.each([
  [".?AVCMergeDoc@@", "class", "CMergeDoc"],
  [".?AUValue@Outer@app@@", "struct", "app::Outer::Value"],
  [".?ATStorage@@", "union", "Storage"],
  [".?AVWorker@?A0x6e75fbfc@@", "class", "`anonymous namespace'::Worker"],
  [".?AV?$ctype@D@std@@", "class", "std::ctype<char>"],
  [
    ".?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@std@@",
    "class",
    "std::basic_string<char, struct std::char_traits<char>, class std::allocator<char>>",
  ],
  [".?AV?$Fixed@$0BA@$0?0$00@@", "class", "Fixed<16, -1, 1>"],
  [".?AV?$A@$$A6AHH@Z@@", "class", "A<int __cdecl(int)>"],
  [
    ".?AV?$A@P6AHHPEAD0@Z@@",
    "class",
    "A<int (__cdecl *)(int, char *, char *)>",
  ],
  [".?AV?$A@PEBD@@", "class", "A<char const *>"],
  [
    ".?AV?$Pair@VFoo@?A0x34DA03D7@@VBar@2@@@",
    "class",
    "Pair<class `anonymous namespace'::Foo, class `anonymous namespace'::Bar>",
  ],
  [".?AU?$W@PEBQEAD@@", "struct", "W<char *const *>"],
  [".?AU?$W@PEDSEAD@@", "struct", "W<char *const volatile *>"],
  [".?AU?$W@PEBQ6AXXZ@@", "struct", "W<void (__cdecl *const *)(void)>"],
  [".?AU?$W@AEAY01P6AXXZ@@", "struct", "W<void (__cdecl *(&)[2])(void)>"],
  [".?AU?$W@PEAY01PEAY02H@@", "struct", "W<int (*(*)[2])[3]>"],
  [".?AU?$W@$$BY0A@H@@", "struct", "W<int[]>"],
  [".?AU?$W@$$A6AXX_E@@", "struct", "W<void __cdecl(void) noexcept>"],
  [".?AU?$W@P6AXX_E@@", "struct", "W<void (__cdecl *)(void) noexcept>"],
  [".?AUCaf\u00e9@@", "struct", "Caf\u00e9"],
  [
    ".?AV<lambda_ffa492133a711270f019f64b7c8b1c1e>@@",
    "class",
    "<lambda_ffa492133a711270f019f64b7c8b1c1e>",
  ],
])("decodes %s", (encoded, tag, name) => {
  expect(readMsvcTypeName(encoded)).toEqual({ tag, name });
});

it.each([
  ["a class local to a function", ".?AUmarshaler@?1??make@impl@@YAHX@Z@"],
  ["trailing text", ".?AVCDoc@@X"],
  ["a missing end", ".?AVCDoc@"],
  ["an unknown back-reference", ".?AVCDoc@7@"],
  ["a type that is not a class", ".H"],
  ["endless nesting", `.?AV?$A@${"PEA".repeat(5000)}H@@`],
  ["growing back-references", `.?AV?$A@${"V?$B@V1@V1@V1@V1@@@".repeat(400)}@@`],
])("leaves %s undecoded", (_, encoded) => {
  expect(readMsvcTypeName(encoded)).toBeNull();
});
