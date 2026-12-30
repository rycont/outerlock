/* outerlocknet.so — Outerlock desktop network enforcer.
 *
 * LD_PRELOAD hook that enforces the effective lock rules the Outerlock desktop
 * app writes to ~/.cache/outerlock.net-rules (network-rule lines, already
 * lock-resolved: the file is empty/absent when unlocked).
 *
 * Supported lines (everything else is ignored, fail-open):
 *   block <domain>                        host suffix, all programs
 *   block <scheme://host>                 host suffix, all programs (no path)
 *   block <domain|scheme://host> program <name>   host suffix, one program
 *   block <ipv4> [program <name>]         literal IPv4, checked in connect()
 *   block program <name>                  all network for that program
 * Lines with a URL path (e.g. https://google.com/search) are IGNORED here;
 * they belong to the browser extension layer.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <netdb.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <unistd.h>
#include <sys/stat.h>
#include <pthread.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>

#define MAX_RULES 512
#define MAX_HOST 256
#define MAX_PROG 64

typedef struct {
    char host[MAX_HOST];   /* suffix to match, or dotted IPv4 literal; empty = any */
    char prog[MAX_PROG];   /* /proc/self/comm to match; empty = any */
    int  host_is_ip;
} rule_t;

static rule_t g_rules[MAX_RULES];
static int g_nrules = 0;
static time_t g_mtime = 0;
static ino_t g_ino = 0;
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_comm[MAX_PROG] = "";
static int g_comm_done = 0;
static int g_disabled = -1; /* -1 unknown, 0 active, 1 bypass */

static char rules_path[512];

static void init_once(void) {
    if (g_disabled != -1) return;
    const char *home = getenv("OUTERLOCK_NET_RULES");
    if (home && *home) {
        snprintf(rules_path, sizeof rules_path, "%s", home);
    } else {
        home = getenv("XDG_CACHE_HOME");
        if (home && *home) snprintf(rules_path, sizeof rules_path, "%s/outerlock.net-rules", home);
        else {
            home = getenv("HOME");
            if (!home || !*home) { g_disabled = 1; return; }
            snprintf(rules_path, sizeof rules_path, "%s/.cache/outerlock.net-rules", home);
        }
    }
    if (getenv("OUTERLOCK_NET_OFF")) g_disabled = 1; else g_disabled = 0;
}

static void load_comm(void) {
    if (g_comm_done) return;
    g_comm_done = 1;
    int fd = open("/proc/self/comm", 0);
    if (fd < 0) return;
    ssize_t n = read(fd, g_comm, MAX_PROG - 1);
    close(fd);
    if (n <= 0) { g_comm[0] = 0; return; }
    g_comm[n] = 0;
    char *nl = strchr(g_comm, '\n');
    if (nl) *nl = 0;
}

/* parse one network-rule line into a rule; return 1 if it is a network rule we own */
static int parse_line(char *line, rule_t *r) {
    while (isspace((unsigned char)*line)) line++;
    size_t len = strlen(line);
    while (len && isspace((unsigned char)line[len-1])) line[--len] = 0;
    if (!len || line[0] == '#') return 0;
    if (strncmp(line, "block ", 6) != 0) return 0;
    line += 6;
    memset(r, 0, sizeof *r);

    char *save = NULL;
    char *tok = strtok_r(line, " \t", &save);
    if (!tok) return 0;
    if (strcmp(tok, "program") == 0) {
        /* block program <name> */
        char *name = strtok_r(NULL, " \t", &save);
        if (!name) return 0;
        snprintf(r->prog, MAX_PROG, "%s", name);
        r->host[0] = 0;
        return 1;
    }
    /* host token: strip scheme, ignore (skip) if it has a path */
    char *host = tok;
    char *scheme = strstr(host, "://");
    if (scheme) host = scheme + 3;
    if (strchr(host, '/')) return 0;          /* path rule: extension layer owns it */
    if (strchr(host, ':')) {                   /* strip :port */
        char *c = strchr(host, ':'); *c = 0;
    }
    if (!*host) return 0;
    snprintf(r->host, MAX_HOST, "%s", host);
    struct in_addr a4;
    r->host_is_ip = inet_pton(AF_INET, r->host, &a4) == 1;
    char *progkw = strtok_r(NULL, " \t", &save);
    if (progkw && strcmp(progkw, "program") == 0) {
        char *name = strtok_r(NULL, " \t", &save);
        if (name) snprintf(r->prog, MAX_PROG, "%s", name);
    }
    return 1;
}

static void maybe_reload(void) {
    init_once();
    if (g_disabled) return;
    struct stat st;
    if (stat(rules_path, &st) != 0) {
        pthread_mutex_lock(&g_mu);
        if (g_nrules) { g_nrules = 0; g_mtime = 0; g_ino = 0; }
        pthread_mutex_unlock(&g_mu);
        return;
    }
    if (st.st_mtime == g_mtime && st.st_ino == g_ino) return;
    char buf[65536];
    int fd = open(rules_path, 0);
    if (fd < 0) return;
    ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n < 0) return;
    buf[n] = 0;
    rule_t tmp[MAX_RULES];
    int nt = 0;
    char *save = NULL;
    for (char *line = strtok_r(buf, "\n", &save); line && nt < MAX_RULES; line = strtok_r(NULL, "\n", &save)) {
        if (parse_line(line, &tmp[nt])) nt++;
    }
    pthread_mutex_lock(&g_mu);
    memcpy(g_rules, tmp, nt * sizeof(rule_t));
    g_nrules = nt;
    g_mtime = st.st_mtime;
    g_ino = st.st_ino;
    pthread_mutex_unlock(&g_mu);
}

static int host_matches(const char *rule_host, const char *host) {
    size_t rl = strlen(rule_host), hl = strlen(host);
    if (rl > hl) return 0;
    if (strcasecmp(rule_host, host + hl - rl) != 0) return 0;
    return rl == hl || host[hl - rl - 1] == '.';
}

/* 1 if (host, this program) is blocked. host may be NULL for program-only checks. */
static int is_blocked(const char *host, int host_is_literal_ip) {
    init_once();
    if (g_disabled) return 0;
    maybe_reload();
    load_comm();
    pthread_mutex_lock(&g_mu);
    int n = g_nrules;
    rule_t rules[MAX_RULES];
    memcpy(rules, g_rules, n * sizeof(rule_t));
    pthread_mutex_unlock(&g_mu);
    for (int i = 0; i < n; i++) {
        if (rules[i].prog[0] && strcmp(rules[i].prog, g_comm) != 0) continue;
        if (!rules[i].host[0]) return 1;             /* program-wide block */
        if (!host) continue;
        if (rules[i].host_is_ip || host_is_literal_ip) {
            if (strcmp(rules[i].host, host) == 0) return 1;
        } else if (host_matches(rules[i].host, host)) return 1;
    }
    return 0;
}

typedef int (*getaddrinfo_fn)(const char *, const char *, const struct addrinfo *, struct addrinfo **);
int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
    static getaddrinfo_fn real = NULL;
    if (!real) real = (getaddrinfo_fn)dlsym(RTLD_NEXT, "getaddrinfo");
    if (node && is_blocked(node, 0)) return EAI_NONAME;
    return real(node, service, hints, res);
}

typedef int (*connect_fn)(int, const struct sockaddr *, socklen_t);
int connect(int fd, const struct sockaddr *addr, socklen_t len) {
    static connect_fn real = NULL;
    if (!real) real = (connect_fn)dlsym(RTLD_NEXT, "connect");
    if (addr && addr->sa_family == AF_INET) {
        char ip[INET_ADDRSTRLEN];
        const struct sockaddr_in *a4 = (const struct sockaddr_in *)addr;
        if (inet_ntop(AF_INET, &a4->sin_addr, ip, sizeof ip) && is_blocked(ip, 1))
            { errno = ECONNREFUSED; return -1; }
        /* program-wide blocks must bite even when the program dialed a raw IP */
        if (is_blocked(NULL, 0)) { errno = ECONNREFUSED; return -1; }
    } else if (addr && addr->sa_family == AF_INET6) {
        if (is_blocked(NULL, 0)) { errno = ECONNREFUSED; return -1; }
    }
    return real(fd, addr, len);
}
