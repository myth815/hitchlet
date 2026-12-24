#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* Reap adopted children even when xterm commands start their own sessions. */
static void signal_children(int signal_number) {
    FILE *children = fopen("/proc/thread-self/children", "r");
    if (children == NULL) {
        perror("read desktop children");
        exit(EXIT_FAILURE);
    }
    int pid;
    while (fscanf(children, "%d", &pid) == 1)
        if (kill(pid, signal_number) < 0 && errno != ESRCH)
            perror("signal desktop child");
    fclose(children);
}

int main(int argc, char *argv[]) {
    sigset_t signals;
    sigemptyset(&signals);
    sigaddset(&signals, SIGTERM);
    sigaddset(&signals, SIGINT);
    sigaddset(&signals, SIGCHLD);
    if (argc < 2 || prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) < 0 ||
        sigprocmask(SIG_BLOCK, &signals, NULL) < 0)
        return EXIT_FAILURE;

    const pid_t desktop = fork();
    if (desktop < 0)
        return EXIT_FAILURE;
    if (desktop == 0) {
        sigprocmask(SIG_UNBLOCK, &signals, NULL);
        execv(argv[1], argv + 1);
        perror("start desktop");
        _exit(EXIT_FAILURE);
    }
    int requested = 0;
    for (;;) {
        pid_t child;
        do {
            child = waitpid(-1, NULL, WNOHANG);
        } while (child > 0 && child != desktop);
        if (child == desktop || (child < 0 && errno == ECHILD))
            break;
        const int signal_number = sigwaitinfo(&signals, NULL);
        if ((requested = signal_number == SIGTERM || signal_number == SIGINT))
            break;
    }
    unsigned int attempts = 0;
    for (;;) {
        const pid_t child = waitpid(-1, NULL, WNOHANG);
        if (child > 0)
            continue;
        if (child < 0 && errno == ECHILD)
            return requested ? EXIT_SUCCESS : EXIT_FAILURE;
        signal_children(attempts++ < 40 ? SIGTERM : SIGKILL);
        nanosleep(&(struct timespec){.tv_nsec = 50000000}, NULL);
    }
}
