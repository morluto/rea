typedef unsigned int rea_loader_word;

__attribute__((used, visibility("default")))
const rea_loader_word rea_loader_value = 0x11111111u;

#if defined(__ELF__)
#define REA_LOADER_POINTER_SECTION ".data.rel.ro"
#elif defined(__APPLE__)
#define REA_LOADER_POINTER_SECTION "__DATA_CONST,__const"
#else
#error "The loader-relocation fixture requires an ELF or Mach-O compiler"
#endif

__attribute__((used, visibility("default"), section(REA_LOADER_POINTER_SECTION)))
const rea_loader_word *volatile const rea_loader_pointer = &rea_loader_value;

extern const rea_loader_word rea_external_const;

__attribute__((noinline, used, visibility("default")))
rea_loader_word rea_loader_reader(void) {
  return rea_external_const;
}

__attribute__((noinline, used, visibility("default")))
void rea_loader_writer(void) {
  *(volatile rea_loader_word *)(void *)&rea_external_const = 0;
}

__attribute__((noinline, used, visibility("default")))
rea_loader_word rea_loader_pointer_reader(void) {
  return *rea_loader_pointer;
}

extern rea_loader_word rea_external(int value);
extern rea_loader_word rea_external_value __attribute__((weak));

__attribute__((noinline, used, visibility("default")))
rea_loader_word rea_loader_got_caller(rea_loader_word value) {
  return rea_external((int)value) + rea_external_value;
}

extern __thread rea_loader_word rea_external_tls
    __attribute__((tls_model("initial-exec")));

__attribute__((noinline, used, visibility("default")))
rea_loader_word rea_loader_tls_reader(void) {
  return rea_external_tls;
}

__attribute__((used, visibility("default"))) void rea_loader_start(void) {
  volatile rea_loader_word result = rea_loader_reader();
  (void)result;
  for (;;) {
  }
}

#undef REA_LOADER_POINTER_SECTION
