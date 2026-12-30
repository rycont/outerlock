#!/usr/bin/env python3
"""Write the production cloudflare.config.ts for the main worker.

The template in workers/main carries `<SET_AT_DEPLOY>` placeholders for the D1
database and the KV namespace, and it does not list the plain-text feature
switches that production runs with. This script fills both from the environment
and refuses to print a config that is missing anything, so a deploy cannot
silently drop a binding.

Environment: OUTERLOCK_D1_ID, OUTERLOCK_KV_ID, OUTERLOCK_R2_BUCKET,
OUTERLOCK_NEXTDNS_WORKER, OUTERLOCK_PASSKEY_ORIGIN, plus the plain-text
switches with the defaults production uses.
"""
import os
import pathlib
import sys

REQUIRED = [
    'OUTERLOCK_D1_ID',
    'OUTERLOCK_KV_ID',
    'OUTERLOCK_R2_BUCKET',
    'OUTERLOCK_NEXTDNS_WORKER',
    'OUTERLOCK_PASSKEY_ORIGIN',
]
missing = [name for name in REQUIRED if not os.environ.get(name)]
if missing:
    sys.exit('missing required environment: ' + ', '.join(missing))

template = pathlib.Path('workers/main/cloudflare.config.template.ts').read_text()
if template.count('<SET_AT_DEPLOY>') != 2:
    sys.exit('template no longer has exactly two placeholders')

switches = {
    'ACCESS_CURRENT_SHADOW_CHECK': 'primary',
    'ACCESS_MODES_ENABLED': '1',
    'ACCESS_OPERATION_JOURNAL': '1',
    'ACCESS_SOCIAL_ENABLED': '1',
    'DEVICE_JWT_ENABLED': '1',
    'NOON_DIAGNOSTIC_SLOT': '1797562800000',
}
extra = ''.join(
    f'\t\t\t{name}: bindings.text("{value}"),\n' for name, value in switches.items()
)
config = template.replace('\t\tenv: {\n', '\t\tenv: {\n' + extra, 1)
config = config.replace(
    'bindings.r2({\n\t\t\t\tname: "outerlock-releases",\n\t\t\t}),',
    'bindings.r2({ name: "%s" }),' % os.environ['OUTERLOCK_R2_BUCKET'],
)
config = config.replace(
    'worker: "outerlock-nextdns",',
    'worker: "%s",' % os.environ['OUTERLOCK_NEXTDNS_WORKER'],
)
config = config.replace(
    'bindings.text("https://outerlock.rycont.workers.dev"),',
    'bindings.text("%s"),' % os.environ['OUTERLOCK_PASSKEY_ORIGIN'],
)
config = config.replace('<SET_AT_DEPLOY>', os.environ['OUTERLOCK_D1_ID'], 1)
config = config.replace('<SET_AT_DEPLOY>', os.environ['OUTERLOCK_KV_ID'], 1)
if '<SET_AT_DEPLOY>' in config:
    sys.exit('a placeholder survived; refusing to write the config')
for name in switches:
    if f'{name}:' not in config:
        sys.exit('missing switch in the written config: ' + name)
sys.stdout.write(config)
