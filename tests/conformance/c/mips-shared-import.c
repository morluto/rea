int rea_mips_so_external_data = 3;
__thread int rea_mips_so_tls_ie = 9;

int rea_mips_so_external(int value)
{
    return value - 1;
}
