#!/usr/bin/env bash
# Build inert host payload. Never load or install it on the build host.
set -euo pipefail
export LC_ALL=C
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
target=${1:?absolute output directory required}
[[ "$target" = /* ]]
source_sha=${2:?full reviewed source SHA required}
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]
[[ "$(uname -m)" = x86_64 ]]
mkdir -p "$target"
cc -O2 -Wall -Wextra -Werror -march=x86-64 -mtune=generic -fPIC -shared \
  -Wl,-z,defs,-z,relro,-z,now,-z,noexecstack \
  -o "$target/outerlockexec.so" "$repo/linux/host-hook/outerlockexec.c" "$repo/linux/host-hook/outerlockreap.c" "$repo/linux/host-hook/outerlocknet-bundled.c" -ldl
python3 - "$target" "$source_sha" <<'PY'
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys

out = Path(sys.argv[1])
elf = out / 'outerlockexec.so'
readelf = lambda flag: subprocess.check_output(['readelf', flag, elf], text=True)
header = readelf('-h')
for field in ('Class: ELF64', 'Data: 2\'s complement, little endian',
              'Machine: Advanced Micro Devices X86-64', 'Type: DYN (Shared object file)'):
    if field not in ' '.join(header.split()):
        raise SystemExit(f'Unsupported host ELF: {field} required')
dynamic = readelf('-d')
if re.findall(r'Shared library: \[([^\]]+)\]', dynamic) != ['libc.so.6'] or re.search(r'\((?:RPATH|RUNPATH|TEXTREL)\)', dynamic):
    raise SystemExit('Unsupported host hook dynamic dependencies')
versions = set(re.findall(r'Name: (\S+)', readelf('--version-info')))
if not versions or any(not re.fullmatch(r'GLIBC_\d+(?:\.\d+)+', v) for v in versions):
    raise SystemExit('Unsupported host hook version dependency')
minimum = max(tuple(map(int, v.removeprefix('GLIBC_').split('.'))) for v in versions)
if minimum > (2, 33):
    raise SystemExit('Host hook exceeds release baseline GLIBC_2.33')
metadata = {'artifact': elf.name, 'source_commit': sys.argv[2],
            'app_id': 'dev.rycont.Outerlock', 'flatpak_arch': 'x86_64', 'flatpak_branch': 'master',
            'elf_class': 'ELF64', 'host_libc': 'glibc', 'min_glibc': '.'.join(map(str, minimum)),
            'sha256': sha256(elf.read_bytes()).hexdigest()}
(out / 'host-hook.json').write_text(json.dumps(metadata, sort_keys=True) + '\n')
PY
