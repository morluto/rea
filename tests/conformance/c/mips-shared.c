extern int rea_mips_so_external(int value);
extern int rea_mips_so_external_data;

#ifdef REA_MIPS_SO_PIE
extern __attribute__((tls_model("initial-exec"))) __thread int
    rea_mips_so_tls_ie;
#define REA_MIPS_SO_OWN_TLS 0
#else
__thread int rea_mips_so_tls = 5;
__attribute__((tls_model("initial-exec"))) __thread int rea_mips_so_tls_ie = 9;
#define REA_MIPS_SO_OWN_TLS rea_mips_so_tls
#endif

__attribute__((noinline)) static int rea_mips_so_local(int value)
{
    return value * 3 + 1;
}

__attribute__((noinline)) int rea_mips_so_exported(int value)
{
    return value + 7;
}

int (*const rea_mips_so_table[])(int) = {
    rea_mips_so_local,
    rea_mips_so_exported,
};

int (*const rea_mips_so_external_pointer)(int) = rea_mips_so_external;

int rea_mips_so_entry(int value)
{
    return rea_mips_so_external(value) + rea_mips_so_external_data +
        rea_mips_so_table[value & 1](value) + rea_mips_so_local(value) +
        rea_mips_so_external_pointer(value) + REA_MIPS_SO_OWN_TLS +
        rea_mips_so_tls_ie;
}
