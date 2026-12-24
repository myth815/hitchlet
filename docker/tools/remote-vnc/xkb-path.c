#include <dlfcn.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>

/* Ubuntu's X server exports this path and defaults it to /usr/bin. */
__attribute__((constructor)) static void use_portable_keyboard_compiler(void) {
    const char *pack = getenv("HITCHLET_VNC_PACK");
    const char **directory = dlsym(RTLD_DEFAULT, "XkbBinDirectory");
    static char bin[PATH_MAX];

    if (directory == NULL)
        return;
    const int length = pack == NULL ? -1 : snprintf(bin, sizeof(bin), "%s/bin", pack);
    if (length < 0 || (size_t)length >= sizeof(bin))
        _Exit(EXIT_FAILURE);
    *directory = bin;
    unsetenv("LD_PRELOAD");
}
