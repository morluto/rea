#import <Foundation/Foundation.h>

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
