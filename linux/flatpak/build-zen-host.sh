#!/usr/bin/env bash
# Build the inert native messaging host the browser launches. It only reads the
# policy snapshot, so it never loads or installs anything on the build host.
# Static, because the browser starts it outside the sandbox and it must not care
# which libc the host happens to have.
set -euo pipefail
export LC_ALL=C
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
target=${1:?absolute output directory required}
[[ "$target" = /* ]]
source_sha=${2:?full reviewed source SHA required}
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]
[[ "$(uname -m)" = x86_64 ]]
mkdir -p "$target"
cc -O2 -Wall -Wextra -Werror -march=x86-64 -mtune=generic -static \
  -Wl,-z,relro,-z,now,-z,noexecstack \
  -o "$target/outerlock-zen-host" "$repo/linux/zen-host/outerlock-zen-host.c"
python3 - "$target" "$source_sha" <<'PY'
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys

out = Path(sys.argv[1])
elf = out / 'outerlock-zen-host'
readelf = lambda flag: subprocess.check_output(['readelf', flag, elf], text=True)
flat = ' '.join(readelf('-h').split())
for field in ('Class: ELF64', 'Data: 2\'s complement, little endian',
              'Machine: Advanced Micro Devices X86-64'):
    if field not in flat:
        raise SystemExit(f'Unsupported host ELF: {field} required')
if 'Type: EXEC' not in flat:
    raise SystemExit('Unsupported host ELF: a static executable is required')
dynamic = readelf('-d')
if 'There is no dynamic section' not in dynamic:
    raise SystemExit('Unsupported host: the binary must not need a dynamic loader')
if re.search(r'\((?:RPATH|RUNPATH|TEXTREL)\)', dynamic):
    raise SystemExit('Unsupported host dynamic entries')
metadata = {
    'artifact': elf.name,
    'source_commit': sys.argv[2],
    'app_id': 'dev.rycont.Outerlock',
    'flatpak_arch': 'x86_64',
    'flatpak_branch': 'master',
    'sha256': sha256(elf.read_bytes()).hexdigest(),
    'size': elf.stat().st_size,
    'linked': 'static',
}
(out / 'zen-host.json').write_text(json.dumps(metadata, indent=2, sort_keys=True) + '\n')
print(json.dumps(metadata, sort_keys=True))
PY
