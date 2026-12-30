#!/usr/bin/env python3
"""Test the actual bundled library using loopback and temporary files only."""
import ctypes
import errno
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile


def lookup(denied=False):
    try:
        found = socket.getaddrinfo('localhost', None, socket.AF_INET)
    except socket.gaierror as exc:
        assert denied and exc.errno == socket.EAI_NONAME, exc
    else:
        assert found and not denied, found


def connect(server, denied=False):
    with socket.socket(server.family, socket.SOCK_STREAM) as client:
        client.settimeout(2)
        try:
            client.connect(server.getsockname())
        except OSError as exc:
            assert denied and exc.errno == errno.ECONNREFUSED, exc
        else:
            assert not denied, 'blocked program connected'
            connection, _ = server.accept()
            connection.close()


def name_process(name):
    libc = ctypes.CDLL(None, use_errno=True)
    assert libc.prctl(15, ctypes.c_char_p(name), 0, 0, 0) == 0
    assert Path('/proc/self/comm').read_text().strip().encode() == name


def probe(root):
    def swap(generation):
        next_link = root / '.next'
        next_link.symlink_to(generation)
        next_link.replace(root / 'current')

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as v4, \
            socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as v6:
        v4.bind(('127.0.0.1', 0))
        v6.bind(('::1', 0))
        for listener in (v4, v6):
            listener.listen()
            listener.settimeout(2)
        name_process(b'ol-other')
        lookup(denied=True)
        connect(v4)
        connect(v6)
        swap('program')
        lookup()
        connect(v4)
        name_process(b'ol-test-vibe')
        lookup(denied=True)
        connect(v4, denied=True)
        connect(v6, denied=True)
        swap('scoped')
        lookup(denied=True)
        connect(v4)
        name_process(b'ol-other')
        lookup()
        swap('ip')
        connect(v4, denied=True)
        connect(v6)
        swap('path-only')
        lookup()
        swap('open')
        name_process(b'ol-test-vibe')
        lookup()
        connect(v4)
        connect(v6)
    print('Network fixture passed: hostname, scoped process, IPv4/IPv6, live policy swaps and allowed traffic.')


def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--probe':
        probe(Path(sys.argv[2]))
        return
    assert len(sys.argv) == 2 and os.geteuid() != 0
    hook = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory() as tmp:
        policy = Path(tmp) / '.var/app/dev.rycont.Outerlock/data/outerlock-policy'
        for generation, rules in {
            'domain': 'block https://LOCALHOST\n',
            'program': 'block program ol-test-vibe\n',
            'scoped': 'block localhost program ol-test-vibe\n',
            'ip': 'block 127.0.0.1\n',
            'path-only': 'block https://localhost/browser-only-path\n',
            'open': '',
        }.items():
            folder = policy / generation
            folder.mkdir(parents=True)
            (folder / 'outerlock.net-rules').write_text(rules)
            (folder / 'outerlock.exec-deny').write_text('')
        (policy / 'current').symlink_to('domain')
        env = os.environ.copy()
        env.pop('OUTERLOCK_POLICY_DIR', None)
        env.update(HOME=tmp, LD_PRELOAD=str(hook))
        subprocess.run([sys.executable, str(Path(__file__).resolve()), '--probe', str(policy)],
                       env=env, check=True, timeout=20)


if __name__ == '__main__':
    main()
