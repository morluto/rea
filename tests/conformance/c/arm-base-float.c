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
