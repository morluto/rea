/* Source-owned SPARC V9 decompilation fixture; compiled but never executed. */
__attribute__((noinline)) long sparc_increment(long value) {
  return value + 7;
}

__attribute__((noinline)) long sparc_choose(long value) {
  if (value > 10) return sparc_increment(value);
  return value - 3;
}

long sparc_entry(void) {
  return sparc_choose(21);
}
