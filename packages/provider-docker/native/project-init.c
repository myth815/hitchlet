// Build on the operator's target Linux architecture with cc -static -Os -s.
// No shell, credential, network capability or persistent release file.
#define _GNU_SOURCE
#include <signal.h>
#include <sys/prctl.h>
#include <unistd.h>

static volatile sig_atomic_t released;
static void stop(int sig) { _exit(128 + sig); }
static void allow(int sig) { released = sig == SIGUSR1; }

int main(int argc, char **argv) {
    if (argc < 2 || getpid() != 1) return 125;
    sigset_t block, previous;
    sigemptyset(&block);
    sigaddset(&block, SIGUSR1);
    struct sigaction action = {.sa_handler = allow};
    struct sigaction cancel = {.sa_handler = stop};
    if (sigaction(SIGTERM, &cancel, NULL) ||
        sigprocmask(SIG_BLOCK, &block, &previous) ||
        sigaction(SIGUSR1, &action, NULL) ||
        prctl(PR_SET_NAME, "hitchlet-wait", 0, 0, 0)) return 125;
    sigset_t wait = previous;
    sigdelset(&wait, SIGUSR1);
    while (!released) sigsuspend(&wait);
    if (sigprocmask(SIG_SETMASK, &previous, NULL)) return 125;
    execvp(argv[1], argv + 1);
    return 126;
}
