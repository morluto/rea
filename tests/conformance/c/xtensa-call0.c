__attribute__((noinline)) unsigned int rea_xtensa_call0_c_scale(unsigned int value,
                                                                unsigned int factor)
{
    return value + factor + 0x1234567u;
}

__attribute__((noinline)) unsigned int rea_xtensa_call0_c_entry(unsigned int value)
{
    unsigned int kept = value ^ 0x5au;
    return rea_xtensa_call0_c_scale(kept, 5u) + kept;
}
