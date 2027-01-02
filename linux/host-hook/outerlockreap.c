/* Outerlock's host-side reaper. A watched CLI tool that was already running when
 * a new lock started ends itself after the grace period, if it is still locked.
 *
 * The app never scans /proc and never signals another process: inside the
 * Flatpak sandbox it cannot see host processes at all. It publishes two files
 * instead. "reap-targets" lists the CLI names the server catalog manages, and
 * "reap-pending" carries the boot id, the deadline and the tools that are
 * locked right now. A hooked process reads them, and only if its own name is a
 * target does it arm anything at all.
 *
 * The wait is a POSIX timer, not alarm(2): a POSIX timer is disarmed and deleted
 * across execve, so a process that execs another one cannot hand it a live
 * timer. alarm(2) survived exec and killed children that had no handler.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "outerlock-hook.h"

#define REAP_MAX_TOOL 64
#define REAP_MAX_TOOLS 256
/* 마감 전에는 이 주기로 다시 본다. */
#define REAP_POLL_SECONDS 30
/* SIGTERM을 보낸 뒤 SIGKILL까지 기다리는 시간. */
#define REAP_KILL_WAIT 5
/* 앱이 걸지 않은 시그널과 겹치지 않도록 실시간 시그널을 쓴다. */
#define REAP_SIGNAL (SIGRTMIN + 3)

static char reap_tool[REAP_MAX_TOOL];
static timer_t reap_timer;
static int reap_timer_created = 0;
/* 0: 마감을 기다린다. 1: SIGTERM을 보낸 뒤 SIGKILL까지 기다린다. */
static volatile sig_atomic_t reap_phase = 0;

/* 정책 디렉터리 루트의 파일(current/ 밖). 스냅샷은 세대별로 갈아 끼우지만
 * 이 파일들은 지금 상태에 대응하므로 루트에 둔다. */
__attribute__((visibility("hidden")))
int outerlock_open_root_file(const char *leaf, int flags) {
    const char *root = secure_getenv("OUTERLOCK_POLICY_DIR");
    const char *home = secure_getenv("HOME");
    char path[4096];
    int len;
    if (root && *root) {
        if (*root != '/') return -1;
        len = snprintf(path, sizeof path, "%s/%s", root, leaf);
    } else {
        if (!home || *home != '/') return -1;
        len = snprintf(path, sizeof path,
            "%s/.var/app/dev.rycont.Outerlock/data/outerlock-policy/%s", home, leaf);
    }
    if (len < 0 || (size_t)len >= sizeof path) return -1;
    /* O_CREAT로 부를 때도 있으므로 모드를 함께 준다(fortify 검사). */
    return open(path, flags | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
}

static int reap_read(const char *leaf, char *buf, size_t size) {
    int fd = outerlock_open_root_file(leaf, O_RDONLY);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & (S_IWGRP | S_IWOTH)) != 0) { close(fd); return -1; }
    size_t total = 0;
    while (total + 1 < size) {
        ssize_t n = read(fd, buf + total, size - 1 - total);
        if (n == 0) break;
        if (n < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        total += (size_t)n;
    }
    close(fd);
    buf[total] = '\0';
    return (int)total;
}

/* 시그널 핸들러에서도 쓰이므로 malloc·strtoll 없이 숫자만 읽는다. */
static long long reap_number(const char *text) {
    long long value = 0;
    while (*text >= '0' && *text <= '9') value = value * 10 + (*text++ - '0');
    return value;
}

/* "boot <id>", "due <epoch>", "tool <name>" 줄만 읽는다. 형식이 틀린 줄은 무시한다. */
static int reap_parse(const char *buf, char *boot, size_t boot_size, long long *due,
                      char tools[][REAP_MAX_TOOL], int max_tools) {
    int count = 0;
    const char *p = buf;
    while (*p) {
        const char *nl = strchr(p, '\n');
        size_t len = nl ? (size_t)(nl - p) : strlen(p);
        if (len > 5 && !memcmp(p, "boot ", 5) && len - 5 < boot_size) {
            memcpy(boot, p + 5, len - 5);
            boot[len - 5] = '\0';
        } else if (len > 4 && !memcmp(p, "due ", 4)) {
            *due = reap_number(p + 4);
        } else if (len > 5 && !memcmp(p, "tool ", 5) && len - 5 < REAP_MAX_TOOL && count < max_tools) {
            memcpy(tools[count], p + 5, len - 5);
            tools[count][len - 5] = '\0';
            count++;
        }
        if (!nl) break;
        p = nl + 1;
    }
    return count;
}

static long long reap_now(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) return -1;
    return (long long)ts.tv_sec;
}

static int reap_boot(char *boot, size_t size) {
    int fd = open("/proc/sys/kernel/random/boot_id", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    ssize_t n = read(fd, boot, size - 1);
    close(fd);
    if (n <= 0) return -1;
    boot[n] = '\0';
    char *nl = strchr(boot, '\n');
    if (nl) *nl = '\0';
    return 0;
}

/* 이름 목록 파일에 이 이름이 있는지. 대상 판별과 목록 변경 추적에 쓴다. */
static int reap_listed(const char *leaf, const char *name) {
    char buf[REAP_MAX_TOOLS * (REAP_MAX_TOOL + 1) + 1];
    if (reap_read(leaf, buf, sizeof buf) <= 0) return 0;
    size_t want = strlen(name);
    const char *p = buf;
    while (*p) {
        const char *nl = strchr(p, '\n');
        size_t len = nl ? (size_t)(nl - p) : strlen(p);
        if (len == want && !memcmp(p, name, want)) return 1;
        if (!nl) break;
        p = nl + 1;
    }
    return 0;
}

/* 같은 도구가 지금도 차단 목록에 있는지. 스냅샷을 다시 읽는다. */
static int reap_still_blocked(const char *tool) {
    char policy[MAX_POLICY + 1];
    ssize_t size = outerlock_read_policy(policy);
    if (size <= 0) return 0;
    size_t want = strlen(tool);
    const char *end = policy + size;
    for (const char *p = policy; p < end;) {
        const char *nl = memchr(p, '\n', (size_t)(end - p));
        if (!nl) break;
        if ((size_t)(nl - p) == want && !memcmp(p, tool, want)) return 1;
        p = nl + 1;
    }
    return 0;
}

static void reap_record(const char *tool) {
    int fd = outerlock_open_root_file("reap-done", O_WRONLY | O_CREAT | O_APPEND);
    if (fd < 0) return;
    char line[160];
    int len = snprintf(line, sizeof line, "%s %ld %lld\n", tool, (long)getpid(), reap_now());
    if (len > 0) {
        ssize_t w = write(fd, line, (size_t)len);
        (void)w;
    }
    close(fd);
}

static void reap_arm(long long seconds) {
    if (!reap_timer_created) return;
    struct itimerspec spec;
    memset(&spec, 0, sizeof spec);
    spec.it_value.tv_sec = (time_t)seconds;
    timer_settime(reap_timer, 0, &spec, NULL);
}

static void reap_disarm(void) {
    if (!reap_timer_created) return;
    struct itimerspec spec;
    memset(&spec, 0, sizeof spec);
    timer_settime(reap_timer, 0, &spec, NULL);
    timer_delete(reap_timer);
    reap_timer_created = 0;
}

/* 이 프로세스가 아직 대상인지, 마감이 지났는지 확인한다.
 * 시그널 핸들러이므로 비동기 시그널 안전한 호출만 쓴다. */
static void reap_check(void) {
    if (reap_phase == 1) {
        kill(getpid(), SIGKILL);
        return;
    }
    /* 목록이 바뀌었으면 그대로 따른다. 대상에서 빠졌으면 조용히 멈춘다. */
    if (!reap_listed("reap-targets", reap_tool)) {
        reap_disarm();
        return;
    }
    char buf[4096];
    if (reap_read("reap-pending", buf, sizeof buf) <= 0) {
        reap_arm(REAP_POLL_SECONDS);
        return;
    }
    char boot[64] = "";
    char tools[REAP_MAX_TOOLS][REAP_MAX_TOOL];
    long long due = 0;
    int count = reap_parse(buf, boot, sizeof boot, &due, tools, REAP_MAX_TOOLS);
    char mine[64] = "";
    if (reap_boot(mine, sizeof mine) != 0 || strcmp(boot, mine) != 0) {
        reap_arm(REAP_POLL_SECONDS);
        return;
    }
    int named = 0;
    for (int i = 0; i < count; i++)
        if (!strcmp(tools[i], reap_tool)) named = 1;
    if (!named) {
        reap_arm(REAP_POLL_SECONDS);
        return;
    }
    long long now = reap_now();
    if (now < 0) {
        reap_arm(REAP_POLL_SECONDS);
        return;
    }
    if (now < due) {
        long long wait = due - now;
        reap_arm(wait > REAP_POLL_SECONDS ? REAP_POLL_SECONDS : wait);
        return;
    }
    /* 풀렸거나 그 도구만 선택 해제됐으면 아무것도 하지 않는다. */
    if (!reap_still_blocked(reap_tool)) {
        reap_arm(REAP_POLL_SECONDS);
        return;
    }
    reap_record(reap_tool);
    kill(getpid(), SIGTERM);
    reap_phase = 1;
    reap_arm(REAP_KILL_WAIT);
}

static void reap_handler(int signal_number, siginfo_t *info, void *context) {
    (void)signal_number;
    (void)info;
    (void)context;
    reap_check();
}

/* 이 프로세스가 서버 카탈로그의 CLI 대상이면 타이머를 건다. 대상이 아니면
 * 시그널 처리기도 타이머도 만들지 않는다. */
__attribute__((visibility("hidden")))
void outerlock_start_reaper(char candidates[][MAX_NAME], int count) {
    for (int i = 0; i < count; i++) {
        if (!reap_listed("reap-targets", candidates[i])) continue;
        memcpy(reap_tool, candidates[i], strlen(candidates[i]) + 1);

        struct sigaction action;
        memset(&action, 0, sizeof action);
        action.sa_sigaction = reap_handler;
        sigemptyset(&action.sa_mask);
        /* 호스트 프로세스의 시스템 호출을 끊지 않는다. */
        action.sa_flags = SA_RESTART | SA_SIGINFO;
        if (sigaction(REAP_SIGNAL, &action, NULL) != 0) return;
        /* 앱이 이 시그널을 막아 두었더라도 전달되게 한다. */
        sigset_t unblocked;
        sigemptyset(&unblocked);
        sigaddset(&unblocked, REAP_SIGNAL);
        sigprocmask(SIG_UNBLOCK, &unblocked, NULL);

        struct sigevent event;
        memset(&event, 0, sizeof event);
        event.sigev_notify = SIGEV_SIGNAL;
        event.sigev_signo = REAP_SIGNAL;
        if (timer_create(CLOCK_MONOTONIC, &event, &reap_timer) != 0) return;
        reap_timer_created = 1;
        reap_arm(REAP_POLL_SECONDS);
        return;
    }
}
