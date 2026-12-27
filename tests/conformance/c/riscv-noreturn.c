volatile unsigned int rea_riscv_stop_code;

__attribute__((noreturn, noinline)) void rea_riscv_stop(unsigned int code)
{
    for (;;)
        rea_riscv_stop_code = code;
}

__attribute__((noinline)) unsigned int rea_riscv_stop_caller(unsigned int code)
{
    if (code == 0u)
        rea_riscv_stop(code);
    return code + 1u;
}
