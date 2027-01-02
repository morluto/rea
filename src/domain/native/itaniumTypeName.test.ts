import { expect, it } from "vitest";

import { readItaniumTypeName } from "./itaniumTypeName.js";

it.each([
  ["5Shape", "Shape"],
  ["*5Shape", "Shape"],
  ["N3app5ShapeE", "app::Shape"],
  ["St13runtime_error", "std::runtime_error"],
  ["NSt6thread6_StateE", "std::thread::_State"],
  ["N12_GLOBAL__N_16HiddenE", "(anonymous namespace)::Hidden"],
  ["3BoxImLi4EE", "Box<unsigned long, 4>"],
  ["3BoxIbLb1EE", "Box<bool, true>"],
  ["3MapIPKcRSsE", "Map<char const*, std::string&>"],
  ["3FunIFvN2ns1AES1_EE", "Fun<void (ns::A, ns::A)>"],
  ["3FunIPFviEE", "Fun<void (*)(int)>"],
  [
    "NSt7__cxx1112basic_stringIcSt11char_traitsIcESaIcEEE",
    "std::__cxx11::basic_string<char, std::char_traits<char>, std::allocator<char>>",
  ],
  ["3FunIM5ShapeKFviE4PairS3_E", "Fun<void (Shape::*)(int) const, Pair, Pair>"],
  ["N3app3FooB1aB5cxx11E", "app::Foo[abi:a][abi:cxx11]"],
  ["3BoxIJidEE", "Box<int, double>"],
  ["3BoxI4MySt4ItemE", "Box<MySt, Item>"],
  ["3FunIFv4MySt4ItemEE", "Fun<void (MySt, Item)>"],
  ["3BoxIM4MySt4ItemE", "Box<Item MySt::*>"],
  ["3BoxI4MyStSt4ItemE", "Box<MySt, std::Item>"],
])("reads %s", (encoded, name) => {
  expect(readItaniumTypeName(encoded)).toBe(name);
});

it.each([
  ["a class local to a function", "ZN3app3runEvE5Local"],
  ["a lambda", "Z4mainEUlvE_"],
  ["a truncated name", "N3app9ShapeE"],
  ["trailing text", "5Shapex"],
  ["an unknown back-reference", "3BoxIS5_E"],
  ["deep nesting", `3BoxI${"P".repeat(100)}iE`],
  [
    "a name that grows with every back-reference",
    `${"3BoxI".concat("4Pair")}${"IS_S_E".repeat(40)}E`,
  ],
])("leaves %s encoded", (_, encoded) => {
  expect(readItaniumTypeName(encoded)).toBeNull();
});
