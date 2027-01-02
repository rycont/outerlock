/* Outerlock's host-side launch filter. The desktop app writes a complete list
 * of denied executable/script names, one per newline. This part of the bundled
 * preload library checks the launched name. The network hooks are separate code
 * in the same library and read the same snapshot generation. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/stat.h>
#include <unistd.h>

#include "outerlock-hook.h"

extern char *program_invocation_short_name;

#define MAX_CAND 6

static int valid_name(const char *name, size_t n) {
    if (n == 0 || n >= MAX_NAME) return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)name[i];
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
            (c >= '0' && c <= '9') || c == '_' || c == '+' ||
            (i > 0 && (c == '.' || c == '-'))) continue;
        return 0;
    }
    return 1;
}

__attribute__((visibility("hidden")))
int outerlock_open_snapshot_file(const char *leaf) {
    const char *root = secure_getenv("OUTERLOCK_POLICY_DIR");
    const char *home = secure_getenv("HOME");
    char path[4096];
    int len;
    if (root && *root) {
        if (*root != '/') return -1;
        len = snprintf(path, sizeof path, "%s/current/%s", root, leaf);
    } else {
        if (!home || *home != '/') return -1;
        len = snprintf(path, sizeof path,
            "%s/.var/app/dev.rycont.Outerlock/data/outerlock-policy/current/%s", home, leaf);
    }
    if (len < 0 || (size_t)len >= sizeof path) return -1;
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & (S_IWGRP | S_IWOTH)) != 0) { close(fd); return -1; }
    return fd;
}

__attribute__((visibility("hidden")))
ssize_t outerlock_read_policy(char buf[MAX_POLICY + 1]) {
    int fd = outerlock_open_snapshot_file("outerlock.exec-deny");
    if (fd < 0) return -1;
    size_t total = 0;
    while (total < MAX_POLICY + 1) {
        ssize_t n = read(fd, buf + total, MAX_POLICY + 1 - total);
        if (n == 0) break;
        if (n < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        total += (size_t)n;
    }
    close(fd);
    if (total > MAX_POLICY) return -1;
    size_t records = 0;
    const char *end = buf + total;
    for (const char *p = buf; p < end;) {
        const char *nl = memchr(p, '\n', (size_t)(end - p));
        if (!nl || ++records > 256 || !valid_name(p, (size_t)(nl - p))) return -1;
        p = nl + 1;
    }
    return (ssize_t)total;
}

static const char *base_of(const char *path) {
    const char *b = strrchr(path, '/');
    return b ? b + 1 : path;
}

static int is_interpreter(const char *name) {
    static const char *const exact[] = {
        "sh","bash","zsh","dash","ash","ksh","node","nodejs","deno","bun",
        "perl","ruby","php","lua","python","python2","python3","env", NULL
    };
    for (int i = 0; exact[i]; i++)
        if (strcmp(name, exact[i]) == 0) return 1;
    /* python3.x style */
    if (strncmp(name, "python3.", 8) == 0) return 1;
    return 0;
}

static void refuse(const char *name) {
    char msg[256];
    int len = snprintf(msg, sizeof msg,
        "Outerlock: 잠금 중에는 %s을(를) 실행할 수 없어요.\n", name);
    if (len > 0) {
        ssize_t w = write(STDERR_FILENO, msg, (size_t)len);
        (void)w;
    }
    _exit(1);
}

/* The global loader may load this object even for processes where it must do
 * nothing. Skip common privileged contexts before touching any policy path. */
__attribute__((visibility("hidden")))
int allow_user_policy(void) {
    uid_t uid = getuid(), euid = geteuid();
    gid_t gid = getgid(), egid = getegid();
    return uid != 0 && euid != 0 && gid != 0 && egid != 0 &&
           uid == euid && gid == egid && getauxval(AT_SECURE) == 0;
}

__attribute__((constructor))
static void outerlockexec_init(void) {
    if (!allow_user_policy()) return;

    /* gather candidate names */
    char cand[MAX_CAND][MAX_NAME];
    int nc = 0;
    const char *a0 = program_invocation_short_name;
    if (a0 && strlen(a0) < MAX_NAME && *a0) {
        snprintf(cand[nc], MAX_NAME, "%s", a0);
        nc++;
    }

    /* Identify the executable without the kernel's 15-character comm truncation. */
    char exe[4096];
    ssize_t exe_len = readlink("/proc/self/exe", exe, sizeof exe - 1);
    if (exe_len > 0 && (size_t)exe_len < sizeof exe - 1) {
        exe[exe_len] = '\0';
        const char *name = base_of(exe);
        if (*name && strlen(name) < MAX_NAME && nc < MAX_CAND) {
            memcpy(cand[nc++], name, strlen(name) + 1);
        }
    }

    /* shebang case: interpreter argv[0] -> argv[1] script basename */
    if (a0 && is_interpreter(a0)) {
        int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            char buf[4096];
            ssize_t n = read(fd, buf, sizeof buf - 1);
            close(fd);
            if (n > 0) {
                /* skip argv[0] */
                size_t off = strnlen(buf, (size_t)n) + 1;
                if (off < (size_t)n && memchr(buf + off, '\0', (size_t)n - off) && buf[off] && buf[off] != '-') {
                    const char *b = base_of(buf + off);
                    if (*b && strlen(b) < MAX_NAME && nc < MAX_CAND) {
                        snprintf(cand[nc], MAX_NAME, "%s", b);
                        nc++;
                        /* extensionless variant (pnpm.js -> pnpm) */
                        char *dot = strrchr(cand[nc-1], '.');
                        if (dot && dot != cand[nc-1] && nc < MAX_CAND) {
                            size_t l = (size_t)(dot - cand[nc-1]);
                            if (l < MAX_NAME) {
                                memcpy(cand[nc], cand[nc-1], l);
                                cand[nc][l] = 0;
                                nc++;
                            }
                        }
                    }
                }
            }
        }
    }

    /* 잠금 전부터 돌던 프로세스도 대상이면 스스로 끝나야 하므로, 차단 목록을
     * 읽기 전에 건다. 목록이 비어 있어도(풀린 상태) 대상 판별은 파일로 한다. */
    outerlock_start_reaper(cand, nc);

    char policy[MAX_POLICY + 1];
    ssize_t size = outerlock_read_policy(policy);
    if (size <= 0) return;

    const char *end = policy + size;
    for (const char *p = policy; p < end;) {
        const char *nl = memchr(p, '\n', (size_t)(end - p));
        if (!nl) return;
        size_t len = (size_t)(nl - p);
        for (int i = 0; i < nc; i++)
            if (strlen(cand[i]) == len && !memcmp(cand[i], p, len))
                refuse(cand[i]);
        p = nl + 1;
    }
}
