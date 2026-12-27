#include <stdarg.h>

volatile unsigned int rea_riscv_global = 7;
volatile unsigned int rea_riscv_abi_sink;
extern unsigned int rea_riscv_probe(unsigned int value);
extern unsigned int rea_riscv_isa_probe(unsigned int value);

struct rea_riscv_abi_pair {
    float x;
    float y;
};

struct rea_riscv_abi_tagged {
    float value;
    int tag;
};

struct rea_riscv_abi_large {
    double first;
    double second;
    float third;
};

__attribute__((noinline)) float rea_riscv_abi_pick(float a, float b, int sel)
{
    return sel ? a : b;
}

__attribute__((noinline)) double rea_riscv_abi_wide(double a, int sel)
{
    return sel ? a : 0.5;
}

__attribute__((noinline)) double rea_riscv_abi_mixed(int i, double d, float f, double e)
{
    rea_riscv_abi_sink = *(volatile unsigned int *)&f;
    return i ? d : e;
}

__attribute__((noinline)) double rea_riscv_abi_split(int a, int b, int c, int d, int e, int f, int g, double x)
{
    rea_riscv_abi_sink = (unsigned int)(a ^ b ^ c ^ d ^ e ^ f ^ g);
    return x;
}

__attribute__((noinline)) struct rea_riscv_abi_pair rea_riscv_abi_pair(struct rea_riscv_abi_pair value, float scale)
{
    struct rea_riscv_abi_pair swapped = { value.y, value.x };
    rea_riscv_abi_sink = *(volatile unsigned int *)&scale;
    return swapped;
}

__attribute__((noinline)) struct rea_riscv_abi_tagged rea_riscv_abi_tagged(struct rea_riscv_abi_tagged value, int tag)
{
    value.tag = tag;
    return value;
}

__attribute__((noinline)) struct rea_riscv_abi_large rea_riscv_abi_large(struct rea_riscv_abi_large value, float scale)
{
    value.third = scale;
    return value;
}

__attribute__((noinline)) long double rea_riscv_abi_quad(long double value, int sel)
{
    rea_riscv_abi_sink = (unsigned int)sel;
    return value;
}

__attribute__((noinline)) unsigned int rea_riscv_abi_variadic(int count, ...)
{
    va_list arguments;
    unsigned int folded = 0;
    va_start(arguments, count);
    for (int index = 0; index < count; index += 1) {
        double value = va_arg(arguments, double);
        folded ^= ((volatile unsigned int *)&value)[1];
        folded ^= (unsigned int)va_arg(arguments, int);
    }
    va_end(arguments);
    return folded;
}

float (*volatile rea_riscv_abi_callback)(float, float, int) = rea_riscv_abi_pick;

__attribute__((noinline)) unsigned int rea_riscv_abi_caller(int sel)
{
    float picked = rea_riscv_abi_pick(1.5f, 2.5f, sel);
    double wide = rea_riscv_abi_wide(3.25, sel);
    double mixed = rea_riscv_abi_mixed(sel, 4.75, 5.5f, 6.125);
    double split = rea_riscv_abi_split(1, 2, 3, 4, 5, 6, sel, 7.25);
    struct rea_riscv_abi_pair pair = rea_riscv_abi_pair((struct rea_riscv_abi_pair){ 8.5f, 9.5f }, 10.5f);
    struct rea_riscv_abi_tagged tagged = rea_riscv_abi_tagged((struct rea_riscv_abi_tagged){ 11.5f, 12 }, sel);
    struct rea_riscv_abi_large large = rea_riscv_abi_large((struct rea_riscv_abi_large){ 13.5, 14.5, 15.5f }, 16.5f);
    long double quad = rea_riscv_abi_quad(22.5L, sel);
    unsigned int folded = rea_riscv_abi_variadic(2, 17.5, sel, 18.5, 19);
    float called = rea_riscv_abi_callback(20.5f, 21.5f, sel);
    return *(unsigned int *)&picked ^ ((unsigned int *)&wide)[1] ^ ((unsigned int *)&mixed)[1] ^
        ((unsigned int *)&split)[1] ^ *(unsigned int *)&pair.x ^ (unsigned int)tagged.tag ^
        ((unsigned int *)&large.second)[1] ^ ((unsigned int *)&quad)[3] ^ folded ^ *(unsigned int *)&called;
}

#if defined(__riscv_float_abi_single)
struct rea_riscv_abi_flagged {
    char flag;
    float value;
};

__attribute__((noinline)) struct rea_riscv_abi_flagged rea_riscv_abi_flagged(struct rea_riscv_abi_flagged value, float scale)
{
    rea_riscv_abi_sink = *(volatile unsigned int *)&scale;
    value.flag ^= 1;
    return value;
}

__attribute__((noinline)) float rea_riscv_abi_fill(float a, float b, float c, float d, float e, float f, float g, float h,
                                                    struct rea_riscv_abi_tagged value, float z)
{
    rea_riscv_abi_sink = *(volatile unsigned int *)&z ^ (unsigned int)value.tag;
    return h;
}

struct rea_riscv_abi_tagged (*volatile rea_riscv_abi_tagged_callback)(struct rea_riscv_abi_tagged, int) = rea_riscv_abi_tagged;

__attribute__((noinline)) unsigned int rea_riscv_abi_single_caller(int sel)
{
    struct rea_riscv_abi_flagged flagged = rea_riscv_abi_flagged((struct rea_riscv_abi_flagged){ 42, 22.5f }, 23.5f);
    float filled = rea_riscv_abi_fill(1.0f, 2.0f, 3.0f, 4.0f, 5.0f, 6.0f, 7.0f, 8.0f,
                                      (struct rea_riscv_abi_tagged){ 27.5f, 28 }, 29.5f);
    struct rea_riscv_abi_tagged tagged = rea_riscv_abi_tagged_callback((struct rea_riscv_abi_tagged){ 31.5f, 32 }, sel);
    return (unsigned int)flagged.flag ^ *(unsigned int *)&filled ^ (unsigned int)tagged.tag;
}

#if defined(REA_RISCV_ABI_UNMODELLED)
struct rea_riscv_abi_spread {
    float value;
    short low;
    short high;
};

__attribute__((noinline)) struct rea_riscv_abi_spread rea_riscv_abi_spread(struct rea_riscv_abi_spread value, int tag)
{
    value.low = (short)tag;
    return value;
}

__attribute__((noinline)) _Float16 rea_riscv_abi_half(_Float16 value)
{
    return value;
}

void (*volatile rea_riscv_abi_spread_callback)(struct rea_riscv_abi_spread, int);

struct rea_riscv_abi_flexible {
    float value;
    int tail[];
};

struct rea_riscv_abi_single {
    float value;
};

typedef union {
    struct rea_riscv_abi_single single;
    unsigned int bits;
} rea_riscv_abi_erased __attribute__((transparent_union));

typedef union {
    float value;
    unsigned int bits;
} rea_riscv_abi_float_first __attribute__((transparent_union));

typedef union {
    struct rea_riscv_abi_single single;
    unsigned long long wide;
} rea_riscv_abi_wider __attribute__((transparent_union));

typedef union {
    unsigned int bits;
    struct rea_riscv_abi_single single;
} rea_riscv_abi_integer_first __attribute__((transparent_union));

__attribute__((noinline)) float rea_riscv_abi_flexible(struct rea_riscv_abi_flexible value, rea_riscv_abi_erased erased,
    rea_riscv_abi_float_first ordinary, rea_riscv_abi_wider wider, rea_riscv_abi_integer_first integer)
{
    return value.value + erased.single.value + ordinary.value + wider.single.value + integer.single.value;
}

struct rea_riscv_abi_padded {
    float value;
    char tag;
    char tail[];
};

struct rea_riscv_abi_unnamed {
    float value;
    unsigned : 1;
};

float __truncdfsf2(double value)
{
    (void)value;
    return 0.0f;
}

__attribute__((noinline)) float rea_riscv_abi_padded(value, unnamed, scale)
    struct rea_riscv_abi_padded value;
    struct rea_riscv_abi_unnamed unnamed;
    float scale;
{
    rea_riscv_abi_sink = *(volatile unsigned int *)&unnamed;
    return value.value * scale;
}

typedef float rea_riscv_abi_lanes __attribute__((vector_size(8)));

__attribute__((noinline)) float rea_riscv_abi_vector(rea_riscv_abi_lanes value)
{
    return value[1];
}

struct rea_riscv_abi_wrapped {
    float _Complex value;
};

struct __attribute__((aligned(16))) rea_riscv_abi_aligned {
    float _Complex value;
};

__attribute__((noinline)) float rea_riscv_abi_complex(float _Complex value, struct rea_riscv_abi_wrapped wrapped, struct rea_riscv_abi_aligned aligned)
{
    rea_riscv_abi_sink = *(volatile unsigned int *)&wrapped;
    rea_riscv_abi_sink = *(volatile unsigned int *)&aligned;
    return __imag__ value;
}

struct rea_riscv_abi_elements {
    float values[2];
};

__attribute__((noinline)) float rea_riscv_abi_elements(struct rea_riscv_abi_elements value)
{
    return value.values[1];
}

struct rea_riscv_abi_bits {
    float value;
    unsigned long long bit : 1;
};

__attribute__((noinline)) struct rea_riscv_abi_bits rea_riscv_abi_bits(struct rea_riscv_abi_bits value, int tag)
{
    value.bit = (unsigned long long)tag & 1u;
    return value;
}

struct rea_riscv_abi_complexes {
    float _Complex first;
    float _Complex second;
};

__attribute__((noinline)) float rea_riscv_abi_complexes(struct rea_riscv_abi_complexes value)
{
    return __imag__ value.second;
}
#endif
#define REA_RISCV_ABI_CALLERS(sel) (rea_riscv_abi_caller(sel) ^ rea_riscv_abi_single_caller(sel))
#else
#define REA_RISCV_ABI_CALLERS(sel) rea_riscv_abi_caller(sel)
#endif

__attribute__((noinline)) unsigned int rea_riscv_entry(unsigned int selector)
{
    return rea_riscv_probe(rea_riscv_isa_probe(REA_RISCV_ABI_CALLERS((int)selector)) + rea_riscv_global);
}
