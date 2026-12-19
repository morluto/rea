struct rea_riscv_abi_empty {};

struct rea_riscv_abi_empties {
    rea_riscv_abi_empty empty[1];
    char flag;
    float value;
};

extern "C" __attribute__((noinline)) struct rea_riscv_abi_empties rea_riscv_abi_empties(
    struct rea_riscv_abi_empties value, int tag)
{
    value.flag = (char)tag;
    return value;
}

struct rea_riscv_abi_member {
    rea_riscv_abi_empty empty;
    char flag;
    float value;
};

extern "C" __attribute__((noinline)) struct rea_riscv_abi_member rea_riscv_abi_member(
    struct rea_riscv_abi_member value, int tag)
{
    value.flag = (char)tag;
    return value;
}

volatile float rea_riscv_abi_member_sink;

extern "C" __attribute__((noinline)) void rea_riscv_abi_member_caller(void)
{
    struct rea_riscv_abi_member value = {};
    value.flag = 0x5a;
    value.value = 1.5f;
    rea_riscv_abi_member_sink = rea_riscv_abi_member(value, 7).value;
}
