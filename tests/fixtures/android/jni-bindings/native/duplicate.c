#include <jni.h>
#include "fixture_jni_Bindings.h"

JNIEXPORT jint JNICALL Java_fixture_jni_Bindings_sharedExport(JNIEnv *env, jclass cls) {
  (void)env; (void)cls;
  return 31;
}
