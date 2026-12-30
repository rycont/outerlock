#!/usr/bin/env python3
"""Refuse to publish a desktop build that cannot run in the sandbox.

The Flatpak packages the Slint app. Two things must hold before it ships:
the app publishes the host policy snapshot the preload hook reads, and its
desktop session store works without host binaries that the sandbox hides.
"""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'outerlock-slint' / 'src'

def main():
    text = '\n'.join(path.read_text(encoding='utf-8') for path in APP.rglob('*.rs'))
    problems = []
    for leaf in ('outerlock.exec-deny', 'outerlock.net-rules'):
        if leaf not in text:
            problems.append(f'host policy snapshot: the app never writes {leaf}')
    if 'outerlock-policy' not in text:
        problems.append('host policy snapshot: no outerlock-policy/current directory')
    if '/usr/bin/secret-tool' in text:
        problems.append('sandbox session store: hardcoded /usr/bin/secret-tool')
    for problem in problems:
        print(f'missing: {problem}')
    if problems:
        print('The desktop build is unfinished; publishing is blocked.')
        return 1
    print('desktop sandbox and host policy checks passed')
    return 0

if __name__ == '__main__':
    sys.exit(main())
