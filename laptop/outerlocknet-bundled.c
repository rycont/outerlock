/* Network half of the bundled outerlockexec.so. Like the standalone legacy
 * hook, this filters hostname resolution and new connects inside the process.
 * It shares the launcher guard and the same owner-only Flatpak snapshot. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <stdbool.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

int outerlock_open_snapshot_file(const char *leaf) __attribute__((visibility("hidden")));
int allow_user_policy(void) __attribute__((visibility("hidden")));

/* Keep the same x86_64 glibc floor as the original release payload. */
extern void *outerlock_dlsym(void *, const char *);
__asm__(".symver outerlock_dlsym,dlsym@GLIBC_2.2.5");

static void program_name(char name[64]) {
    int fd = open("/proc/self/comm", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t n = read(fd, name, 63);
    close(fd);
    if (n <= 0) { name[0] = '\0'; return; }
    name[n] = '\0';
    name[strcspn(name, "\n")] = '\0';
}

static bool matches(char *line, const char *program, const char *host, bool address_only) {
    char *save = NULL;
    char *verb = strtok_r(line, " \t\r", &save);
    char *subject = strtok_r(NULL, " \t\r", &save);
    if (!verb || strcmp(verb, "block") || !subject) return false;
    if (!strcmp(subject, "program")) {
        char *name = strtok_r(NULL, " \t\r", &save);
        return name && !strtok_r(NULL, " \t\r", &save) && !strcmp(program, name);
    }
    if (!host) return false;
    char *scope = strtok_r(NULL, " \t\r", &save);
    if (scope) {
        char *name = strtok_r(NULL, " \t\r", &save);
        if (strcmp(scope, "program") || !name || strcmp(program, name) ||
            strtok_r(NULL, " \t\r", &save)) return false;
    }
    if (!strncmp(subject, "https://", 8)) subject += 8;
    else if (!strncmp(subject, "http://", 7)) subject += 7;
    if (strpbrk(subject, "/?#@")) return false; /* Browser-only URL rules. */
    char *port = strchr(subject, ':');
    if (port) {
        if (!port[1] || strspn(port + 1, "0123456789") != strlen(port + 1)) return false;
        *port = '\0';
    }
    const size_t n = strlen(subject), h = strlen(host);
    if (!n || n > h) return false;
    struct in_addr a4;
    bool ip_rule = inet_pton(AF_INET, subject, &a4) == 1;
    if (address_only || ip_rule) return ip_rule && !strcmp(subject, host);
    return !strncasecmp(subject, host + h - n, n) && (h == n || host[h - n - 1] == '.');
}

/* A browser filters its own pages (the extension), and filtering name
 * resolution inside it also breaks its XHR to unrelated hosts. Leave the whole
 * browser process tree alone here: every Firefox/Zen child process runs the
 * same executable, so this covers socket and content processes too. The name
 * comes from /proc/self/exe, which a process cannot claim for itself. */
static bool browser_process(void) {
    static int cached; /* 0 unknown, 1 browser, 2 anything else */
    if (cached) return cached == 1;
    char exe[4096];
    ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
    bool found = false;
    if (n > 0) {
        exe[n] = '\0';
        const char *base = strrchr(exe, '/');
        base = base ? base + 1 : exe;
        static const char *const names[] = {
            "firefox", "firefox-bin", "firefox-esr", "firefox-developer-edition",
            "zen", "zen-bin", "zen-browser", NULL
        };
        for (int i = 0; names[i]; i++)
            if (!strcmp(base, names[i])) { found = true; break; }
    }
    cached = found ? 1 : 2;
    return found;
}

static bool blocked(const char *host, bool address_only) {
    if (!allow_user_policy()) return false;
    if (browser_process()) return false;
    int fd = outerlock_open_snapshot_file("outerlock.net-rules");
    if (fd < 0) return false;
    /* Follow current on each call, so atomic snapshot swaps work for live
     * processes. Never reuse a stale/missing file or hold locks across fork. */
    char data[65536];
    size_t total = 0;
    while (total < sizeof(data)) {
        ssize_t n = read(fd, data + total, sizeof(data) - total);
        if (n == 0) break;
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return false;
        }
        total += (size_t)n;
    }
    close(fd);
    if (!total || total == sizeof(data) || data[total-1] != '\n' || memchr(data, 0, total)) return false;
    data[total] = '\0';
    char name[64] = "";
    program_name(name);
    char *save = NULL;
    for (char *line = strtok_r(data, "\n", &save); line; line = strtok_r(NULL, "\n", &save))
        if (matches(line, name, host, address_only)) return true;
    return false;
}

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **result) {
    const int saved = errno;
    if (node && blocked(node, false)) { errno = saved; return EAI_NONAME; }
    int (*real)(const char *, const char *, const struct addrinfo *, struct addrinfo **) =
        outerlock_dlsym(RTLD_NEXT, "getaddrinfo");
    if (!real) { errno = ENOSYS; return EAI_SYSTEM; }
    errno = saved;
    return real(node, service, hints, result);
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
    const int saved = errno;
    /* Never inspect beyond the supplied sockaddr length. */
    if (addr && len >= sizeof(sa_family_t)) {
        if (addr->sa_family == AF_INET && len >= sizeof(struct sockaddr_in)) {
            char ip[INET_ADDRSTRLEN];
            const struct sockaddr_in *a4 = (const struct sockaddr_in *)addr;
            if (blocked(inet_ntop(AF_INET, &a4->sin_addr, ip, sizeof ip), true)) {
                errno = ECONNREFUSED;
                return -1;
            }
        } else if (addr->sa_family == AF_INET6 && len >= sizeof(struct sockaddr_in6) && blocked(NULL, true)) {
            errno = ECONNREFUSED;
            return -1;
        }
    }
    int (*real)(int, const struct sockaddr *, socklen_t) = outerlock_dlsym(RTLD_NEXT, "connect");
    if (!real) { errno = ENOSYS; return -1; }
    errno = saved;
    return real(fd, addr, len);
}
