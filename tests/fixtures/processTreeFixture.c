#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static const char *oracle_path;

static void fact(const char *name, int pid, int parent, int status) {
  char line[160];
  int fd = open(oracle_path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0600);
  if (fd < 0) _exit(90);
  int size = snprintf(line, sizeof line, "%s %d %d %d\n", name, pid, parent, status);
  if (write(fd, line, size) != size) _exit(91);
  close(fd);
}

static void *idle_thread(void *argument) { return argument; }

static int reap(pid_t pid) {
  int status;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR) _exit(92);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static void pause_ms(long milliseconds) {
  struct timespec delay = {milliseconds / 1000, (milliseconds % 1000) * 1000000};
  while (nanosleep(&delay, &delay) < 0 && errno == EINTR) {
  }
}

static int grandchild(const char *self, const char *image, const char *ready, const char *stage, const char *worker) {
  if (strcmp(stage, "first") == 0) {
    fact("grandchild-reexec", getpid(), getppid(), 0);
    execl(image, image, "grandchild", self, image, ready, "second", worker, oracle_path, (char *)0);
    _exit(93);
  }
  fact("grandchild-same-image", getpid(), getppid(), 0);
  prctl(PR_SET_NAME, "renamed-only");
  if (write(atoi(ready), "r", 1) != 1) _exit(94);
  for (int attempt = 0; attempt < 5000 && getppid() == atoi(worker); attempt++) pause_ms(1);
  fact("grandchild-adopted", getpid(), getppid(), 0);
  return getppid() == atoi(worker) ? 95 : 4;
}

static void lineage(const char *self, const char *image) {
  int ready[2], settled[2];
  if (pipe(ready) != 0 || pipe2(settled, O_CLOEXEC) != 0) _exit(96);
  pid_t worker = fork();
  if (worker == 0) {
    pid_t child = fork();
    if (child == 0) {
      char descriptor[16], parent[16];
      int keep = fcntl(settled[1], F_DUPFD, 0);
      if (keep < 0) _exit(97);
      snprintf(descriptor, sizeof descriptor, "%d", ready[1]);
      snprintf(parent, sizeof parent, "%d", getppid());
      fact("grandchild-first", getpid(), getppid(), 0);
      execl(image, image, "grandchild", self, image, descriptor, "first", parent, oracle_path, (char *)0);
      _exit(98);
    }
    char byte;
    if (read(ready[0], &byte, 1) != 1) _exit(99);
    fact("worker", getpid(), getppid(), 0);
    _exit(3);
  }
  close(settled[1]);
  fact("worker-status", worker, getpid(), reap(worker));
  char byte;
  if (read(settled[0], &byte, 1) != 0) _exit(100);
  close(settled[0]);
  close(ready[0]);
  close(ready[1]);
}

static void observe_parent(const char *stage, pid_t expected) {
  for (int attempt = 0; attempt < 5000; attempt++) {
    pid_t parent = getppid();
    if (parent == expected) {
      fact(stage, getpid(), parent, 0);
      return;
    }
    pause_ms(1);
  }
  _exit(101);
}

static void adoptions(const char *mode) {
  pid_t root = getpid();
  int ready[2];
  int through_middle = strcmp(mode, "direct") != 0;
  int stay = strcmp(mode, "stay") == 0;
  if (prctl(PR_SET_CHILD_SUBREAPER, 1L) || pipe(ready)) _exit(102);
  fact("root", root, getppid(), 0);
  pid_t middle = fork();
  if (middle < 0) _exit(103);
  if (middle == 0) {
    middle = getpid();
    if (through_middle && prctl(PR_SET_CHILD_SUBREAPER, 1L)) _exit(104);
    fact("middle", middle, getppid(), 0);
    pid_t worker = fork();
    if (worker < 0) _exit(105);
    char byte;
    if (worker == 0) {
      worker = getpid();
      fact("worker", worker, getppid(), 0);
      pid_t leaf = fork();
      if (leaf < 0) _exit(106);
      if (leaf == 0) {
        close(ready[0]);
        observe_parent("born", worker);
        if (write(ready[1], "b", 1) != 1) _exit(107);
        observe_parent("adopted", through_middle ? middle : root);
        if (write(ready[1], "a", 1) != 1) _exit(108);
        observe_parent("final", stay ? middle : root);
        _exit(0);
      }
      close(ready[1]);
      _exit(read(ready[0], &byte, 1) == 1 && byte == 'b' ? 0 : 109);
    }
    close(ready[1]);
    if (reap(worker) || read(ready[0], &byte, 1) != 1 || byte != 'a') _exit(110);
    _exit(stay ? reap(-1) : 0);
  }
  close(ready[0]);
  close(ready[1]);
  if (reap(middle) || (!stay && reap(-1))) _exit(111);
}

static int interact(void) {
  char line[32];
  if (write(1, "tree-marker\r\n", 13) != 13) return 67;
  ssize_t size = read(0, line, sizeof line);
  int file = open("observed/result.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (file < 0 || size <= 0 || write(file, line, size) != size) return 68;
  close(file);
  return 0;
}

int main(int count, char **arguments) {
  if (count == 8 && strcmp(arguments[1], "grandchild") == 0) {
    oracle_path = arguments[7];
    return grandchild(arguments[2], arguments[3], arguments[4], arguments[5], arguments[6]);
  }
  if (count != 4) return 64;
  const char *mode = arguments[1];
  oracle_path = arguments[2];
  if (strcmp(mode, "direct") == 0 || strcmp(mode, "via") == 0 || strcmp(mode, "stay") == 0) {
    adoptions(mode);
    return interact();
  }
  if (strcmp(mode, "empty") != 0) {
    pid_t first = fork();
    if (first == 0) _exit(7);
    pid_t second = fork();
    if (second == 0) _exit(8);
    fact("root", getpid(), getppid(), 0);
    fact("first", first, getpid(), reap(first));
    fact("second", second, getpid(), reap(second));
  }
  if (strcmp(mode, "burst") == 0) {
    for (int index = 0; index < 500; index++) {
      pid_t child = fork();
      if (child == 0) _exit(0);
      fact("burst", child, getpid(), reap(child));
    }
    return 0;
  }
  if (strcmp(mode, "hold") == 0) {
    pid_t held = fork();
    if (held == 0) {
      pause_ms(60000);
      _exit(0);
    }
    fact("held", held, getpid(), 0);
    if (write(1, "holding\r\n", 9) != 9) return 65;
    reap(held);
    return 0;
  }
  pthread_t thread;
  if (pthread_create(&thread, 0, idle_thread, 0) != 0) return 66;
  pthread_join(thread, 0);
  if (strcmp(mode, "empty") != 0) lineage(arguments[0], arguments[3]);
  if (strcmp(mode, "extra") == 0) {
    pid_t extra = fork();
    if (extra == 0) _exit(0);
    fact("extra", extra, getpid(), reap(extra));
  }
  return interact();
}
