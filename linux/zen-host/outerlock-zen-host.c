/*
 * Native messaging host for the Outerlock browser extension.
 *
 * The extension asks {"get":"policy"} and gets the lock decision the desktop
 * app already published for the host hook: {"locked":bool,"rules":[...]}.
 * The device secret never leaves the app, and this host only reads files.
 *
 * Fail-open: an unreadable or malformed snapshot answers {"error":...}, which
 * the extension treats as "no policy", the same as an offline fetch.
 */
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_MESSAGE (1024 * 1024)
#define MAX_RULES (65536)

static char *policy_dir(void) {
    static char buffer[PATH_MAX];
    const char *explicit = getenv("OUTERLOCK_POLICY_DIR");
    if (explicit && *explicit) {
        snprintf(buffer, sizeof buffer, "%s", explicit);
        return buffer;
    }
    const char *home = getenv("HOME");
    if (!home || !*home) return NULL;
    /* The Flatpak app writes under its own data directory. */
    snprintf(buffer, sizeof buffer, "%s/.var/app/dev.rycont.Outerlock/data/outerlock-policy", home);
    struct stat st;
    if (stat(buffer, &st) == 0) return buffer;
    const char *data = getenv("XDG_DATA_HOME");
    if (data && *data) snprintf(buffer, sizeof buffer, "%s/outerlock-policy", data);
    else snprintf(buffer, sizeof buffer, "%s/.local/share/outerlock-policy", home);
    return buffer;
}

/* The reader pins one immutable generation, so status and rules cannot mix. */
static int pin_generation(const char *dir, char *out, size_t size) {
    char link[PATH_MAX];
    snprintf(link, sizeof link, "%s/current", dir);
    char target[PATH_MAX];
    ssize_t n = readlink(link, target, sizeof target - 1);
    if (n <= 0 || (size_t)n >= sizeof target - 1) return -1;
    target[n] = '\0';
    if (target[0] == '/') {
        if (strlen(target) >= size) return -1;
        strcpy(out, target);
        return 0;
    }
    int written = snprintf(out, size, "%s/%s", dir, target);
    if (written < 0 || (size_t)written >= size) return -1;
    return 0;
}

static int read_whole(const char *path, char *out, size_t size) {
    FILE *file = fopen(path, "r");
    if (!file) return -1;
    size_t n = fread(out, 1, size - 1, file);
    fclose(file);
    out[n] = '\0';
    return 0;
}

static int read_message(char *out, size_t size) {
    unsigned char header[4];
    if (fread(header, 1, 4, stdin) != 4) return -1;
    size_t length = (size_t)header[0] | (size_t)header[1] << 8 | (size_t)header[2] << 16 |
                    (size_t)header[3] << 24;
    if (length == 0 || length >= size) return -1;
    if (fread(out, 1, length, stdin) != length) return -1;
    out[length] = '\0';
    return 0;
}

static void send_message(const char *body) {
    size_t length = strlen(body);
    unsigned char header[4] = {(unsigned char)(length & 0xff), (unsigned char)(length >> 8 & 0xff),
                               (unsigned char)(length >> 16 & 0xff),
                               (unsigned char)(length >> 24 & 0xff)};
    fwrite(header, 1, 4, stdout);
    fwrite(body, 1, length, stdout);
    fflush(stdout);
}

/* Rules are single lines from the app; escaping keeps the JSON valid whatever
 * they contain, and a control byte is refused rather than escaped. */
static int append_escaped(char **cursor, const char *line, size_t length) {
    for (size_t i = 0; i < length; i++) {
        unsigned char c = (unsigned char)line[i];
        if (c < 0x20) return -1;
        if (c == '"' || c == '\\') *(*cursor)++ = '\\';
        *(*cursor)++ = (char)c;
    }
    return 0;
}

static int build_policy(const char *dir, char *out, size_t size) {
    char generation[PATH_MAX];
    if (pin_generation(dir, generation, sizeof generation) != 0)
        return snprintf(out, size, "{\"error\":\"policy unavailable\"}"), 0;
    char status[128];
    char path[PATH_MAX + 64];
    if (snprintf(path, sizeof path, "%s/outerlock.status", generation) >= (int)sizeof path)
        return -1;
    if (read_whole(path, status, sizeof status) != 0)
        return snprintf(out, size, "{\"error\":\"policy unavailable\"}"), 0;
    char *space = strchr(status, ' ');
    const char *state = space ? space + 1 : status;
    int locked = strncmp(state, "locked", 6) == 0;
    if (!locked && strncmp(state, "unlocked", 8) != 0)
        return snprintf(out, size, "{\"error\":\"invalid policy\"}"), 0;

    static char rules[MAX_RULES];
    if (snprintf(path, sizeof path, "%s/outerlock.net-rules", generation) >= (int)sizeof path)
        return -1;
    rules[0] = '\0';
    FILE *file = fopen(path, "r");
    if (file) {
        size_t n = fread(rules, 1, sizeof rules - 1, file);
        fclose(file);
        rules[n] = '\0';
    }

    char *cursor = out;
    char *end = out + size - 1;
    int written = snprintf(cursor, (size_t)(end - cursor), "{\"locked\":%s,\"rules\":[",
                           locked ? "true" : "false");
    if (written < 0 || written >= end - cursor) return -1;
    cursor += written;
    const char *line = rules;
    int first = 1;
    while (*line) {
        const char *eol = strchr(line, '\n');
        size_t length = eol ? (size_t)(eol - line) : strlen(line);
        if (length) {
            if (cursor + length * 2 + 4 >= end) return -1;
            if (!first) *cursor++ = ',';
            *cursor++ = '"';
            if (append_escaped(&cursor, line, length) != 0) return -1;
            *cursor++ = '"';
            first = 0;
        }
        if (!eol) break;
        line = eol + 1;
    }
    written = snprintf(cursor, (size_t)(end - cursor), "]}");
    if (written < 0 || written >= end - cursor) return -1;
    return 0;
}

int main(void) {
    static char request[4096];
    static char reply[MAX_RULES + 512];
    for (;;) {
        if (read_message(request, sizeof request) != 0) return 0;
        if (!strstr(request, "\"get\"") || !strstr(request, "policy")) {
            send_message("{\"error\":\"unknown request\"}");
            continue;
        }
        const char *dir = policy_dir();
        if (!dir) {
            send_message("{\"error\":\"policy unavailable\"}");
            continue;
        }
        if (build_policy(dir, reply, sizeof reply) != 0) {
            send_message("{\"error\":\"policy too large\"}");
            continue;
        }
        send_message(reply);
    }
}
