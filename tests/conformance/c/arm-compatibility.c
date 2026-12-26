#ifdef REA_ARM_V5TEJ
__asm__(".eabi_attribute 6, 5");
#endif

unsigned int rea_arm_compatibility(unsigned int value)
{
    return value * 3u + 7u;
}

#ifdef REA_ARM_HARDWARE_DIVIDE
__attribute__((target("arm"))) int rea_arm_divide(int value, int divisor)
{
    return value / divisor;
}

__attribute__((target("thumb"))) unsigned int
rea_arm_divide_thumb(unsigned int value, unsigned int divisor)
{
    return value / divisor;
}

__attribute__((target("arm"), naked)) void rea_arm_privileged(void)
{
    __asm__ volatile("hvc #1\n\tsmc #1\n\tbx lr");
}
#endif
