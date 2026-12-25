#import <Foundation/Foundation.h>
#include <stdint.h>

@interface NSObject (REASelectorFixture)
- (id)reaFixtureTransform:(id)value;
@end

__attribute__((noinline))
id reaInvokeSelector(NSObject *receiver, id value) {
    return [receiver reaFixtureTransform:value];
}

__attribute__((noinline))
int reaOrdinaryCallee(int value) {
    return value + 1;
}

__attribute__((noinline))
int reaInvokeOrdinary(int value) {
    return reaOrdinaryCallee(value);
}

__attribute__((section("__TEXT,__cstring"), used))
static const char reaCstringFallbackTarget[] = "REA_CSTRING_ADRP_FALLBACK_TARGET";

__attribute__((section("__TEXT,__cstring"), used))
static const char reaCstringNearMatchControl[] = "REA_CSTRING_NEAR_MATCH_CONTROL";

__attribute__((noinline))
uintptr_t reaFormBiasedCstringAddress(void) {
    uintptr_t tagged;
    __asm__ volatile(
        "adrp %0, _reaCstringFallbackTarget@PAGE\n"
        "add %0, %0, _reaCstringFallbackTarget@PAGEOFF\n"
        "sub %0, %0, #0x20\n"
        : "=r"(tagged)
    );
    return tagged;
}

__attribute__((noinline))
uintptr_t reaFormNearMatchCstringAddress(void) {
    uintptr_t tagged;
    __asm__ volatile(
        "adrp %0, (_reaCstringNearMatchControl+1)@PAGE\n"
        "add %0, %0, (_reaCstringNearMatchControl+1)@PAGEOFF\n"
        "sub %0, %0, #0x20\n"
        : "=r"(tagged)
    );
    return tagged;
}
