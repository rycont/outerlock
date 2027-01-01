#!/usr/bin/env python3
"""Drive the native messaging host the way the browser does: a 4-byte length,
that many bytes of JSON, and the same shape back. The host only reads the
policy snapshot the desktop app published, so every case is a fixture."""
import json, os, pathlib, struct, subprocess, sys, tempfile

HOST = sys.argv[1] if len(sys.argv) > 1 else './outerlock-zen-host'


def policy_dir(root, name='gen-1', status='1700000000 locked\n', rules='block a.example\n^https://b.example/$\n'):
    generation = pathlib.Path(root) / name
    generation.mkdir(parents=True)
    (generation / 'outerlock.status').write_text(status)
    (generation / 'outerlock.net-rules').write_text(rules)
    os.symlink(name, pathlib.Path(root) / 'current')
    return str(root)


def ask(directory, message=b'{"get":"policy"}'):
    env = dict(os.environ)
    env['OUTERLOCK_POLICY_DIR'] = directory
    body = struct.pack('<I', len(message)) + message
    out = subprocess.run([HOST], input=body, capture_output=True, env=env, check=True).stdout
    assert len(out) >= 4, out
    (length,) = struct.unpack('<I', out[:4])
    return json.loads(out[4:4 + length])


with tempfile.TemporaryDirectory() as root:
    directory = policy_dir(root)
    assert ask(directory) == {'locked': True, 'rules': ['block a.example', '^https://b.example/$']}, 'locked policy'
    assert ask(directory, b'{"get":"something"}') == {'error': 'unknown request'}, 'unknown request'

with tempfile.TemporaryDirectory() as root:
    directory = policy_dir(root, status='1700000000 unlocked\n', rules='')
    assert ask(directory) == {'locked': False, 'rules': []}, 'unlocked and empty'

with tempfile.TemporaryDirectory() as root:
    directory = policy_dir(root, rules='block a.example\nblock "quoted\\\\.example"\n')
    assert ask(directory)['rules'] == ['block a.example', 'block "quoted\\\\.example"'], 'escaping'

with tempfile.TemporaryDirectory() as root:
    assert ask(os.path.join(root, 'missing')) == {'error': 'policy unavailable'}, 'missing snapshot'

with tempfile.TemporaryDirectory() as root:
    directory = policy_dir(root)
    os.unlink(os.path.join(directory, 'current'))
    assert ask(directory) == {'error': 'policy unavailable'}, 'no pinned generation'

print('PASS host protocol, escaping, and fail-open')
