volatile unsigned int rea_xtensa_c_global = 3;

__attribute__((noinline)) unsigned int rea_xtensa_c_scale(unsigned int value,
                                                          unsigned int factor)
{
    return value * factor + 0x1234567u;
}

__attribute__((noinline)) unsigned int rea_xtensa_c_entry(void)
{
    return rea_xtensa_c_scale(rea_xtensa_c_global, 5u);
}
