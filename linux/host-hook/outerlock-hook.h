/* Shared between the launch filter and the reaper, which are one library. */
#ifndef OUTERLOCK_HOOK_H
#define OUTERLOCK_HOOK_H

#include <sys/types.h>

#define MAX_NAME 64
#define MAX_POLICY (256 * MAX_NAME)

/* current/outerlock.exec-deny를 읽는다. 실패하면 -1. */
__attribute__((visibility("hidden")))
ssize_t outerlock_read_policy(char buf[MAX_POLICY + 1]);

/* 대기 파일이 이 프로세스를 대상으로 하면 스스로 종료하는 스레드를 띄운다. */
__attribute__((visibility("hidden")))
void outerlock_start_reaper(char candidates[][MAX_NAME], int count);

#endif
