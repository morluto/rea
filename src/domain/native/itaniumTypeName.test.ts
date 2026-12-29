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
])("reads %s", (encoded, name) => {
  expect(readItaniumTypeName(encoded)).toBe(name);
});

it.each([
  ["ZN3app3runEvE5Local", "app::run()::Local"],
  ["ZN3app3runEvE5Local_0", "app::run()::Local"],
  ["ZN3app3runEiPKcE5Local__12_", "app::run(int, char const*)::Local"],
  [
    "ZZN3app3runEvENKUlvE_clEvE1L",
    "app::run()::{lambda()#1}::operator()() const::L",
  ],
  ["ZNKO3app3Obj3getEvE1L", "app::Obj::get() const &&::L"],
  ["ZN3app3ObjC2EiE1L", "app::Obj::Obj(int)::L"],
  ["ZN3app3ObjD1EvE1L", "app::Obj::~Obj()::L"],
  ["ZN3app3ObjcvbEvE1L", "app::Obj::operator bool()::L"],
  ["ZlsRSoRK3ObjE1L", "operator<<(std::ostream&, Obj const&)::L"],
  ["Z4mainE1S", "main::S"],
  ["Z3runvEUt0_", "run()::{unnamed type#2}"],
  ["Z3runiEd_UlvE_", "run(int)::{default arg#1}::{lambda()#1}"],
])("reads the class local to a function %s", (encoded, name) => {
  expect(readItaniumTypeName(encoded)).toBe(name);
});

it.each([
  ["Z4mainEUlvE_", "main::{lambda()#1}"],
  ["Z4mainEUliPKcE1_", "main::{lambda(int, char const*)#3}"],
  ["Z4mainEUlT_RT0_E_", "main::{lambda(auto:1, auto:2&)#1}"],
  ["Z4mainEUlDpT_E_", "main::{lambda(auto:1...)#1}"],
  ["N3app7handlerMUlvE_E", "app::handler::{lambda()#1}"],
  [
    "Z4callIZ4mainEUlT_E_EvS0_E1L",
    "call<main::{lambda(auto:1)#1}>(main::{lambda(auto:1)#1})::L",
  ],
])("reads the lambda %s", (encoded, name) => {
  expect(readItaniumTypeName(encoded)).toBe(name);
});

it.each([
  ["Z2fnIiEvT_E1L", "fn<int>(int)::L"],
  ["Z2fnIJicEEvDpT_E1L", "fn<int, char>(int, char)::L"],
  ["Z2fnIJEEvDpT_E1L", "fn<>()::L"],
  [
    "Z2fnIJicEEvPFvDpT_EDpPS0_E1L",
    "fn<int, char>(void (*)(int, char), int*, char*)::L",
  ],
  ["Z2ntILi3EEvRAT__iE1L", "nt<3>(int (&) [3])::L"],
  ["Z2fnI1AEvNT_4typeEE1L", "fn<A>(A::type)::L"],
  [
    "ZZ4mainENKUlT_E0_clIiEEDaS_E1L",
    "main::{lambda(auto:1)#2}::operator()<int>(int) const::L",
  ],
  [
    "3BoxIZ1fIiEvOT_E1LZ1gIcEvS2_E1ME",
    "Box<f<int>(int&&)::L, g<char>(char&&)::M>",
  ],
])("resolves the template parameters of %s", (encoded, name) => {
  expect(readItaniumTypeName(encoded)).toBe(name);
});

it.each([
  ["3FunIDoFvvEE", "Fun<void () noexcept>"],
  ["3FunIFvvREE", "Fun<void () &>"],
  ["3FunIFvvOEE", "Fun<void () &&>"],
  ["4GainILf40000000EE", "Gain<(float)2>"],
  ["4GainILf3f000000EE", "Gain<(float)0.5>"],
  ["4GainILf3dcccccdEE", "Gain<(float)0.1>"],
  ["4GainILf80000000EE", "Gain<(float)-0>"],
  ["4GainILf7f800000EE", "Gain<(float)[7f800000]>"],
  ["4GainILd3fb999999999999aEE", "Gain<(double)0.1>"],
])("reads the template argument in %s", (encoded, name) => {
  expect(readItaniumTypeName(encoded)).toBe(name);
});

it.each([
  ["a function without its class", "ZN3app3runEv"],
  ["a lambda without its number", "Z4mainEUlvE"],
  ["a template parameter outside a template", "Z3runT_E1L"],
  ["a template parameter past the last argument", "Z2fnIiEvT0_E1L"],
  ["a constructor outside a class", "ZC1EvE1L"],
  ["packs of different lengths", "Z2fnIJiEJicEEvDpPFT_T0_EE1L"],
  ["a float value of the wrong size", "4GainILf4000EE"],
  ["an expression", "3BoxIXsr3FooE5valueEE"],
  [
    "a template parameter that grows with every reference",
    `Z1fIiEvPFvT_E${Array.from({ length: 30 }, (_, index) => {
      const last = `S${(index * 2 + 1).toString(36).toUpperCase()}_`;
      return `PFv${last}${last}E`;
    }).join("")}E1L`,
  ],
  ["a lambda longer than the limit", `Z4mainEUl${"i".repeat(1000)}E_`],
  ["a local class longer than the limit", `Z3runvE4090${"x".repeat(4090)}`],
  ["a plain name longer than the limit", `4097${"x".repeat(4097)}`],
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

it("reads names of up to 4,096 characters", () => {
  const lambda = (parameters: number): string =>
    `Z4mainEUl${"i".repeat(parameters)}E_`;
  expect(readItaniumTypeName(lambda(816))).toHaveLength(4096);
  expect(readItaniumTypeName(lambda(817))).toBeNull();
  expect(readItaniumTypeName(`4096${"x".repeat(4096)}`)).toHaveLength(4096);
});
