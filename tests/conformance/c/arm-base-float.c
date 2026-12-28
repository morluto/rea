float rea_arm_compatibility(float value)
{
    return value * 3.0f + 7.0f;
}

__attribute__((pcs("aapcs-vfp")))
float rea_arm_explicit_vfp(float value)
{
    return value + 1.0f;
}

double rea_arm_base_scale(double value)
{
    return value * 3.0 + 7.0;
}

__attribute__((pcs("aapcs-vfp")))
double rea_arm_vfp_scale(double value)
{
    return value * 3.0 + 7.0;
}

double rea_arm_base_load(const double *value)
{
    return *value + 1.0;
}

float rea_arm_base_absolute(const float *value)
{
    return __builtin_fabsf(value[0] + value[1]);
}

__attribute__((naked))
double rea_arm_base_split(void)
{
    __asm__(
        "vmov.f32 s0, #1.0\n"
        "vmov.f32 s1, #2.0\n"
        "vmov r0, s0\n"
        "vmov r1, s1\n"
        "bx lr\n");
}

__attribute__((naked))
float rea_arm_base_stack_load(void)
{
    __asm__(
        "sub sp, sp, #16\n"
        "ldr r0, [sp], #16\n"
        "bx lr\n");
}

__attribute__((pcs("aapcs-vfp")))
double rea_arm_vfp_load(const double *value)
{
    return *value + 1.0;
}

__attribute__((pcs("aapcs-vfp")))
double rea_arm_vfp_unchanged(double value, int *items, int count)
{
    do {
        *items++ ^= count;
    } while (--count);
    return value;
}

__attribute__((naked, pcs("aapcs-vfp")))
double rea_arm_vfp_pop(void)
{
    __asm__(
        "push {r0, r1, r2, lr}\n"
        "bl rea_arm_vfp_load\n"
        "pop {r0, r1, r2, pc}\n");
}

__attribute__((naked, pcs("aapcs-vfp")))
double rea_arm_vfp_zero_test(void)
{
    __asm__(
        "vmov.f64 d0, #1.0\n"
        "vmov r0, r1, d0\n"
        "lsls r1, r1, #1\n"
        "bxeq lr\n"
        "vadd.f64 d0, d0, d0\n"
        "bx lr\n");
}

__attribute__((pcs("aapcs-vfp")))
double rea_arm_vfp_running_sum(double *items, int count)
{
    double sum = 0.0;
    do {
        sum += *items;
        *items++ = sum;
    } while (--count);
    return sum;
}

void rea_arm_ignored(double value)
{
}
