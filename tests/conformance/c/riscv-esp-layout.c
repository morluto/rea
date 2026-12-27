#define REA_FLASH __attribute__((section(".flash.text"), noinline))
#define REA_IRAM __attribute__((section(".iram0.text"), noinline))

volatile int rea_riscv_esp_sink;
const int rea_riscv_esp_table[2] = {7, 9};

REA_FLASH __attribute__((noreturn)) void rea_riscv_esp_restart(void) {
  for (;;) rea_riscv_esp_sink = 1;
}

REA_FLASH int rea_riscv_esp_sum(int left, int right) {
  return left + right + rea_riscv_esp_table[1];
}

REA_FLASH void rea_riscv_esp_main(void) {
  rea_riscv_esp_sink = rea_riscv_esp_sum(2, 3);
  rea_riscv_esp_restart();
}

REA_FLASH void rea_riscv_esp_next(void) { rea_riscv_esp_sink = 0x5a5a; }

REA_IRAM void rea_riscv_esp_entry(void) {
  rea_riscv_esp_main();
}
