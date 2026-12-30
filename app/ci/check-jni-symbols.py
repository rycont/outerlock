#!/usr/bin/env python3
"""Every native method the app declares must exist in the library that runs it.

A Java `native` declaration with no matching exported symbol compiles cleanly and
only fails on the device, at the moment the method is first called - which is how
a shipped build reached the phone with an UnsatisfiedLinkError. This compares the
declarations against the symbols the built libraries actually export.

Usage: check-jni-symbols.py <library directory> <java source directory>...
"""
import pathlib
import re
import subprocess
import sys

DECLARATION = re.compile(r"\bnative\s+[\w$.<>\[\]]+\s+(\w+)\s*\(")
PACKAGE = re.compile(r"^package\s+([\w.]+);", re.MULTILINE)


def exported(path: pathlib.Path) -> set[str]:
    result = subprocess.run(
        ["nm", "-D", "--defined-only", str(path)],
        capture_output=True,
        text=True,
        check=True,
    )
    names = set()
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) >= 3:
            names.add(fields[-1])
    return names


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    directory = pathlib.Path(sys.argv[1])
    libraries = sorted(directory.glob("*.so"))
    if not libraries:
        print(f"no libraries in {directory}", file=sys.stderr)
        return 1
    symbols: set[str] = set()
    for library in libraries:
        symbols |= exported(library)
    declared = 0
    missing = []
    for root in sys.argv[2:]:
        for path in sorted(pathlib.Path(root).rglob("*.java")):
            text = path.read_text()
            package = PACKAGE.search(text)
            prefix = "Java_"
            if package:
                prefix += package.group(1).replace(".", "_") + "_"
            prefix += path.stem + "_"
            for name in DECLARATION.findall(text):
                declared += 1
                symbol = prefix + name
                if symbol not in symbols:
                    missing.append(f"{path.name}: {symbol}")
    if missing:
        print("native declarations with no exported symbol:")
        for entry in missing:
            print(f"  {entry}")
        return 1
    print(f"{declared} native declarations, all exported by {len(libraries)} libraries")
    return 0


if __name__ == "__main__":
    sys.exit(main())
