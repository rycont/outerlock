#!/usr/bin/env python3
"""dev.rycont.outerlock native messaging host.
Answers {"get":"rules"} with {"locked":bool,"rules":[network-rule lines]}
read from the desktop app's cache: ~/.cache/outerlock.status and
~/.cache/outerlock.net-rules. Read-only; fail-open."""
import json, os, struct, sys

def read_message():
    hdr = sys.stdin.buffer.read(4)
    if len(hdr) < 4:
        return None
    (n,) = struct.unpack("<I", hdr)
    if n > 1024 * 1024:
        return None
    data = sys.stdin.buffer.read(n)
    if len(data) < n:
        return None
    return json.loads(data.decode("utf-8"))

def send(obj):
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()

def flatpak_state(root):
    """Pin one immutable generation so a refresh cannot mix status and rules."""
    root = os.path.realpath(root)
    current = os.path.realpath(os.path.join(root, "current"))
    if os.path.dirname(current) != root or not os.path.basename(current).startswith("gen-"):
        return {"error": "policy unavailable"}
    try:
        with open(os.path.join(current, "outerlock.status")) as f:
            stamp, state = f.read(128).strip().split(" ", 1)
            if not stamp.isdecimal() or state not in ("locked", "unlocked"):
                return {"error": "invalid policy"}
        with open(os.path.join(current, "outerlock.net-rules")) as f:
            rules = [line.strip() for line in f.read(65536).splitlines() if line.strip()]
        return {"locked": state == "locked", "rules": rules}
    except (OSError, ValueError):
        return {"error": "policy unavailable"}


def current_state():
    flatpak = os.environ.get("OUTERLOCK_POLICY_DIR")
    if flatpak:
        return flatpak_state(flatpak)
    cache = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    locked = False
    try:
        with open(os.path.join(cache, "outerlock.status")) as f:
            locked = f.read().strip().split(" ", 1)[-1] == "locked"
    except OSError:
        pass
    rules = []
    try:
        with open(os.path.join(cache, "outerlock.net-rules")) as f:
            rules = [ln.strip() for ln in f if ln.strip()]
    except OSError:
        pass
    return {"locked": locked, "rules": rules}

def main():
    while True:
        msg = read_message()
        if msg is None:
            return
        if isinstance(msg, dict) and msg.get("get") == "rules":
            send(current_state())
        else:
            send({"error": "unknown request"})

if __name__ == "__main__":
    main()
