#!/usr/bin/env python3
"""Write the production cloudflare.config.ts for the server.

The template carries `<SET_AT_DEPLOY>` placeholders for the D1 database, the
mailbox that may command the lock and the address the lock listens on. Values
that must not live in git come from the environment; the script refuses to print
a config with anything left unfilled, so a deploy cannot silently drop a binding.

Environment: OUTERLOCK_D1_ID, OUTERLOCK_R2_BUCKET, OUTERLOCK_ALLOWED_FROM,
OUTERLOCK_MAIL_COMMAND_TO, OUTERLOCK_PASSKEY_ORIGIN.
"""
import os
import pathlib
import sys

REQUIRED = [
    'OUTERLOCK_D1_ID',
    'OUTERLOCK_R2_BUCKET',
    'OUTERLOCK_ALLOWED_FROM',
    'OUTERLOCK_MAIL_COMMAND_TO',
    'OUTERLOCK_PASSKEY_ORIGIN',
]
missing = [name for name in REQUIRED if not os.environ.get(name)]
if missing:
    sys.exit('missing required environment: ' + ', '.join(missing))

template = pathlib.Path('server/cloudflare.config.template.ts').read_text()
if template.count('<SET_AT_DEPLOY>') != 3:
    sys.exit('template no longer has exactly three placeholders')

filled = template
for value in (
    os.environ['OUTERLOCK_D1_ID'],
    os.environ['OUTERLOCK_ALLOWED_FROM'],
    os.environ['OUTERLOCK_MAIL_COMMAND_TO'],
):
    filled = filled.replace('<SET_AT_DEPLOY>', value, 1)

filled = filled.replace(
    "bindings.r2({ name: 'outerlock-releases' })",
    "bindings.r2({ name: '%s' })" % os.environ['OUTERLOCK_R2_BUCKET'],
)
filled = filled.replace(
    "bindings.text('https://outerlock.rycont.workers.dev')",
    "bindings.text('%s')" % os.environ['OUTERLOCK_PASSKEY_ORIGIN'],
)
# How long an install that predates the device secret may keep reading /locked
# without one. Empty means no grace at all.
grace = os.environ.get('OUTERLOCK_LOCKED_GRACE_UNTIL', '')
if grace and 'LOCKED_GRACE_UNTIL' not in filled:
    origin = "bindings.text('%s')" % os.environ['OUTERLOCK_PASSKEY_ORIGIN']
    filled = filled.replace(
        origin,
        origin + ",\n            LOCKED_GRACE_UNTIL: bindings.text('%s')" % grace,
        1,
    )
if '<SET_AT_DEPLOY>' in filled:
    sys.exit('a placeholder survived; refusing to write the config')
sys.stdout.write(filled)
