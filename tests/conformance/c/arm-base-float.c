float rea_arm_compatibility(float value)
{
    return value * 3.0f + 7.0f;
}

__attribute__((pcs("aapcs-vfp")))
float rea_arm_explicit_vfp(float value)
{
    return value + 1.0f;
}
