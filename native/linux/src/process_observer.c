#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/perf_event.h>
#include <poll.h>
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define DATA_PAGES 16
#define MAX_CPUS 1024
#define EXIT_NOT_RELEASED 125
#define COMMAND_BYTES 32
#define SMALLEST_RECORD_BYTES 40
#define SETTLE_NS 1000000u

enum kind { FORKED = 'f', EXITED = 'x', EXECUTED = 'e', MAPPED = 'm' };

struct record {
  uint64_t time;
  uint32_t order;
  uint32_t pid;
  uint32_t parent;
  uint32_t tid;
  char kind;
  char name[16];
};

struct ring {
  int cpu;
  int fd;
  struct perf_event_mmap_page *page;
};

static struct ring rings[MAX_CPUS];
static struct pollfd descriptors[MAX_CPUS + 1];
static int ring_count;
static size_t page_size;
static struct record *records;
static uint32_t record_limit;
static uint32_t record_count;
static uint64_t omitted;
static struct record *batch;
static uint32_t batch_count;
static uint32_t *unmapped;
static uint32_t unmapped_count;
static char online_before[4096];

static uint64_t now(void) {
  struct timespec value;
  clock_gettime(CLOCK_MONOTONIC, &value);
  return (uint64_t)value.tv_sec * 1000000000u + (uint64_t)value.tv_nsec;
}

static bool read_online(char *output, size_t size) {
  int fd = open("/sys/devices/system/cpu/online", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  ssize_t length = read(fd, output, size - 1);
  close(fd);
  if (length <= 0) return false;
  output[length] = 0;
  return true;
}

static int open_event(pid_t pid, int cpu) {
  struct perf_event_attr attributes = {
      .type = PERF_TYPE_SOFTWARE,
      .size = sizeof attributes,
      .config = PERF_COUNT_SW_DUMMY,
      .sample_type = PERF_SAMPLE_TID | PERF_SAMPLE_TIME,
      .read_format = PERF_FORMAT_LOST,
      .inherit = 1,
      .exclude_kernel = 1,
      .exclude_hv = 1,
      .task = 1,
      .comm = 1,
      .comm_exec = 1,
      .mmap = 1,
      .sample_id_all = 1,
      .watermark = 1,
      .wakeup_watermark = (uint32_t)(DATA_PAGES * page_size / 4),
      .use_clockid = 1,
      .clockid = CLOCK_MONOTONIC,
  };
  return (int)syscall(SYS_perf_event_open, &attributes, pid, cpu, -1, PERF_FLAG_FD_CLOEXEC);
}

static void close_rings(void) {
  for (int index = 0; index < ring_count; index++) {
    if (rings[index].page != MAP_FAILED) munmap(rings[index].page, (DATA_PAGES + 1) * page_size);
    close(rings[index].fd);
  }
  ring_count = 0;
}

static bool open_ring(pid_t pid, int cpu, const char **stage) {
  *stage = "perf_event_open";
  int fd = open_event(pid, cpu);
  if (fd < 0) return false;
  struct ring *ring = &rings[ring_count++];
  *ring = (struct ring){.cpu = cpu, .fd = fd, .page = MAP_FAILED};
  *stage = "mmap";
  ring->page = mmap(NULL, (DATA_PAGES + 1) * page_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  return ring->page != MAP_FAILED;
}

static bool open_rings(pid_t pid, const char **stage) {
  *stage = "online_cpus";
  if (!read_online(online_before, sizeof online_before)) return false;
  char *cursor = online_before;
  while (*cursor >= '0' && *cursor <= '9') {
    long first = strtol(cursor, &cursor, 10);
    long last = first;
    if (*cursor == '-') last = strtol(cursor + 1, &cursor, 10);
    for (long cpu = first; cpu <= last; cpu++) {
      if (ring_count == MAX_CPUS) {
        errno = E2BIG;
        *stage = "online_cpus";
        return false;
      }
      if (!open_ring(pid, (int)cpu, stage)) return false;
    }
    if (*cursor == ',') cursor++;
  }
  errno = EINVAL;
  return ring_count > 0;
}

static void copy_record(const struct ring *ring, uint64_t offset, void *output, size_t size) {
  size_t bytes = DATA_PAGES * page_size;
  const char *data = (const char *)ring->page + page_size;
  size_t start = offset % bytes;
  size_t head = size < bytes - start ? size : bytes - start;
  memcpy(output, data + start, head);
  memcpy((char *)output + head, data, size - head);
}

static bool forget_unmapped(uint32_t pid) {
  for (uint32_t index = 0; index < unmapped_count; index++)
    if (unmapped[index] == pid) {
      unmapped[index] = unmapped[--unmapped_count];
      return true;
    }
  return false;
}

static void keep(struct record record) {
  if (record.kind == MAPPED && !forget_unmapped(record.pid)) return;
  if (record_count == record_limit) {
    omitted++;
    return;
  }
  if (record.kind == EXITED && record.pid == record.tid) forget_unmapped(record.pid);
  if (record.kind == EXECUTED) {
    forget_unmapped(record.pid);
    unmapped[unmapped_count++] = record.pid;
  }
  records[record_count++] = record;
}

static void decode(const struct perf_event_header *header, const char *bytes) {
  uint32_t identity[4] = {0};
  struct record record = {0};
  if (header->size < sizeof *header + sizeof identity + sizeof record.time) return;
  memcpy(&record.time, bytes + header->size - sizeof record.time, sizeof record.time);
  memcpy(identity, bytes + sizeof *header, sizeof identity);
  record.pid = identity[0];
  if (header->type == PERF_RECORD_FORK || header->type == PERF_RECORD_EXIT) {
    record.kind = header->type == PERF_RECORD_FORK ? FORKED : EXITED;
    record.parent = identity[1];
    record.tid = identity[2];
  } else if (header->type == PERF_RECORD_COMM && (header->misc & PERF_RECORD_MISC_COMM_EXEC)) {
    record.kind = EXECUTED;
    record.tid = identity[1];
    const char *name = bytes + sizeof *header + 2 * sizeof(uint32_t);
    size_t available = header->size - sizeof *header - 4 * sizeof(uint32_t) - sizeof record.time;
    size_t length = strnlen(name, available < sizeof record.name ? available : sizeof record.name - 1);
    memcpy(record.name, name, length);
  } else if (header->type == PERF_RECORD_MMAP) {
    record.kind = MAPPED;
    record.tid = identity[1];
  } else {
    return;
  }
  record.order = batch_count;
  batch[batch_count++] = record;
}

static int by_time(const void *left, const void *right) {
  const struct record *a = left;
  const struct record *b = right;
  if (a->time != b->time) return a->time < b->time ? -1 : 1;
  return a->order < b->order ? -1 : a->order > b->order;
}

static void drain(uint64_t until) {
  static char bytes[UINT16_MAX + 1];
  batch_count = 0;
  for (int index = 0; index < ring_count; index++) {
    struct ring *ring = &rings[index];
    uint64_t head = __atomic_load_n(&ring->page->data_head, __ATOMIC_ACQUIRE);
    uint64_t tail = ring->page->data_tail;
    while (tail < head) {
      struct perf_event_header header;
      uint64_t time;
      copy_record(ring, tail, &header, sizeof header);
      if (header.size < sizeof header + sizeof time || header.size > head - tail) exit(70);
      copy_record(ring, tail, bytes, header.size);
      memcpy(&time, bytes + header.size - sizeof time, sizeof time);
      if (time > until) break;
      decode(&header, bytes);
      tail += header.size;
    }
    __atomic_store_n(&ring->page->data_tail, tail, __ATOMIC_RELEASE);
  }
  qsort(batch, batch_count, sizeof *batch, by_time);
  for (uint32_t index = 0; index < batch_count; index++) keep(batch[index]);
}

static void finish(void) {
  uint64_t end = now();
  uint64_t lost = 0;
  char online_after[sizeof online_before];
  bool stable = read_online(online_after, sizeof online_after) && strcmp(online_before, online_after) == 0;
  for (int index = 0; index < ring_count; index++)
    if (ioctl(rings[index].fd, PERF_EVENT_IOC_DISABLE, 0) != 0) exit(71);
  drain(UINT64_MAX);
  for (int index = 0; index < ring_count; index++) {
    uint64_t counts[2];
    if (read(rings[index].fd, counts, sizeof counts) != sizeof counts) exit(72);
    lost += counts[1];
  }
  for (uint32_t index = 0; index < record_count; index++) {
    const struct record *record = &records[index];
    if (record->time > end) continue;
    printf("{\"type\":\"record\",\"kind\":\"%c\",\"time_ns\":\"%" PRIu64 "\",\"pid\":%d,\"parent_pid\":%d,\"tid\":%d,\"name_hex\":\"",
           record->kind, record->time, (int)record->pid, (int)record->parent, (int)record->tid);
    for (size_t at = 0; at < sizeof record->name && record->name[at] != 0; at++)
      printf("%02x", (unsigned char)record->name[at]);
    printf("\"}\n");
  }
  printf("{\"type\":\"end\",\"end_ns\":\"%" PRIu64 "\",\"lost_records\":%" PRIu64 ",\"omitted_records\":%" PRIu64 ",\"cpu_set_stable\":%s}\n",
         end, lost, omitted, stable ? "true" : "false");
  if (fflush(stdout) != 0) exit(73);
}

static void refuse(const char *type, const char *stage, int code) {
  printf("{\"type\":\"%s\",\"stage\":\"%s\",\"system_error\":%d}\n", type, stage, code);
  if (fflush(stdout) != 0) exit(73);
}

static struct sockaddr_un address_of(const char *path) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  if (strlen(path) >= sizeof address.sun_path) exit(64);
  strcpy(address.sun_path, path);
  return address;
}

static void read_command(char line[COMMAND_BYTES]) {
  size_t length = 0;
  while (length < COMMAND_BYTES - 1) {
    ssize_t size = read(STDIN_FILENO, line + length, 1);
    if (size < 0 && errno == EINTR) continue;
    if (size <= 0) exit(0);
    if (line[length++] == '\n') break;
  }
  line[length] = 0;
}

static bool command(const char *expected) {
  char line[COMMAND_BYTES];
  read_command(line);
  return strcmp(line, expected) == 0;
}

static pid_t expected_target(void) {
  char line[COMMAND_BYTES];
  char newline;
  int pid;
  read_command(line);
  if (sscanf(line, "attach %d%c", &pid, &newline) != 2 || newline != '\n' || pid <= 0) exit(76);
  return pid;
}

static void report_launcher(const char *type, pid_t pid, const char *stage, int code) {
  if (stage == NULL)
    printf("{\"type\":\"%s\",\"pid\":%d}\n", type, pid);
  else
    printf("{\"type\":\"%s\",\"pid\":%d,\"stage\":\"%s\",\"system_error\":%d}\n", type, pid, stage, code);
  if (fflush(stdout) != 0) exit(73);
}

static void wait_readable(int fd) {
  struct pollfd waiting[2] = {{.fd = STDIN_FILENO, .events = POLLIN}, {.fd = fd, .events = POLLIN}};
  while (poll(waiting, 2, -1) < 0)
    if (errno != EINTR) exit(74);
  if (waiting[0].revents != 0) exit(0);
}

static int observe(const char *path, const char *limit) {
  const char *stage;
  record_limit = (uint32_t)strtoul(limit, NULL, 10);
  records = calloc(record_limit, sizeof *records);
  unmapped = calloc(record_limit, sizeof *unmapped);
  if (record_limit == 0 || records == NULL || unmapped == NULL) return 64;
  if (!open_ring(0, sched_getcpu(), &stage)) {
    refuse("unavailable", stage, errno);
    return 0;
  }
  close_rings();
  struct sockaddr_un address = address_of(path);
  int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (listener < 0 || bind(listener, (struct sockaddr *)&address, sizeof address) != 0 || listen(listener, 1) != 0) {
    refuse("unavailable", "listen", errno);
    return 0;
  }
  printf("{\"type\":\"listening\"}\n");
  fflush(stdout);
  pid_t target = expected_target();
  wait_readable(listener);
  int launcher = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
  struct ucred peer;
  socklen_t size = sizeof peer;
  if (launcher < 0 || getsockopt(launcher, SOL_SOCKET, SO_PEERCRED, &peer, &size) != 0 || peer.uid != geteuid()) return 75;
  close(listener);
  unlink(path);
  if (peer.pid != target) {
    report_launcher("refused", peer.pid, "peer_pid", EPERM);
    return 75;
  }
  bool observing = open_rings(target, &stage);
  if (observing) {
    stage = "allocate";
    batch = calloc((size_t)ring_count * (DATA_PAGES * page_size / SMALLEST_RECORD_BYTES), sizeof *batch);
    observing = batch != NULL;
  }
  if (!observing) {
    int code = errno;
    close_rings();
    report_launcher("refused", target, stage, code);
  } else {
    report_launcher("ready", target, NULL, 0);
  }
  if (!command("release\n")) return 76;
  if (send(launcher, "r", 1, MSG_NOSIGNAL) != 1) return 77;
  wait_readable(launcher);
  printf("{\"type\":\"started\"}\n");
  fflush(stdout);
  close(launcher);
  if (!observing) return 0;
  for (int index = 0; index < ring_count; index++) descriptors[index] = (struct pollfd){.fd = rings[index].fd, .events = POLLIN};
  descriptors[ring_count] = (struct pollfd){.fd = STDIN_FILENO, .events = POLLIN};
  while (true) {
    if (poll(descriptors, (nfds_t)ring_count + 1, 100) < 0 && errno != EINTR) return 74;
    drain(now() - SETTLE_NS);
    for (int index = 0; index < ring_count; index++)
      if (descriptors[index].revents & (POLLHUP | POLLERR)) descriptors[index].fd = -1;
    if (descriptors[ring_count].revents != 0) {
      if (!command("stop\n")) return 76;
      finish();
      return 0;
    }
  }
}

static int launch(const char *path, char **target) {
  struct sockaddr_un address = address_of(path);
  int channel = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (channel < 0 || connect(channel, (struct sockaddr *)&address, sizeof address) != 0) return EXIT_NOT_RELEASED;
  char released;
  ssize_t size;
  do size = read(channel, &released, 1);
  while (size < 0 && errno == EINTR);
  if (size != 1) return EXIT_NOT_RELEASED;
  execvp(target[0], target);
  perror("execvp(3) failed.");
  return 1;
}

int main(int count, char **arguments) {
  page_size = (size_t)sysconf(_SC_PAGESIZE);
  if (count == 4 && strcmp(arguments[1], "observe") == 0) return observe(arguments[2], arguments[3]);
  if (count >= 4 && strcmp(arguments[1], "launch") == 0) return launch(arguments[2], arguments + 3);
  return 64;
}
