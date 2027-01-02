/* Test the actual guard without setuid, file capabilities, or a host preload. */
#define _GNU_SOURCE
#include <assert.h>
#include <sys/auxv.h>
#include <unistd.h>

static uid_t uid = 1000, euid = 1000;
static gid_t gid = 1000, egid = 1000;
static unsigned long secure = 1;
static uid_t sim_uid(void) { return uid; }
static uid_t sim_euid(void) { return euid; }
static gid_t sim_gid(void) { return gid; }
static gid_t sim_egid(void) { return egid; }
static unsigned long sim_getauxval(unsigned long key) {
    assert(key == AT_SECURE);
    return secure;
}

#define getuid sim_uid
#define geteuid sim_euid
#define getgid sim_gid
#define getegid sim_egid
#define getauxval sim_getauxval
#include "../outerlockexec.c"
#include "../outerlockreap.c"

int main(void) {
    assert(!allow_user_policy());
    secure = 0;
    assert(allow_user_policy());
    euid = 0;
    assert(!allow_user_policy());
    uid = 0;
    assert(!allow_user_policy());
    uid = euid = 1000;
    egid = 1111;
    assert(!allow_user_policy());
    gid = egid = 0;
    assert(!allow_user_policy());
    gid = egid = 1000;
    euid = 1001;
    assert(!allow_user_policy());
    puts("Passed: root IDs, UID/GID mismatch and AT_SECURE cannot reach user policy.");
    return 0;
}
