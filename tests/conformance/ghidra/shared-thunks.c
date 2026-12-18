__attribute__((noinline, visibility("default"))) int rea_ghidra_shared_leaf(
    int value) {
  return value * 3 + 1;
}

__attribute__((noinline, visibility("default"))) int rea_ghidra_shared_entry(
    int value) {
  return rea_ghidra_shared_leaf(value) + 2;
}
