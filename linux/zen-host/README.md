# Zen native messaging host

The extension holds no credential. The desktop app already has the device
secret and publishes the lock decision for the host hook, so this small host
answers the extension with that same decision over native messaging:

```
{"get":"policy"}  →  {"locked":true,"rules":["block example.com", …]}
```

`rules` are the published `outerlock.net-rules` lines: Pluck rules and bounded
URL patterns. The host reads one pinned generation (`current` → `gen-*`) so the
status and the rules cannot come from different snapshots, and it answers
`{"error":…}` when there is nothing readable. The extension treats an error, a
missing host or a timeout as "no policy", the same as the old offline fetch.

## Where the snapshot is read from

1. `$OUTERLOCK_POLICY_DIR`
2. `$HOME/.var/app/dev.rycont.Outerlock/data/outerlock-policy` (the Flatpak app)
3. `$XDG_DATA_HOME/outerlock-policy`, else `$HOME/.local/share/outerlock-policy`

## Installing

Firefox and Zen look for the host manifest in
`~/.mozilla/native-messaging-hosts/<name>.json`. `dev.rycont.outerlock.json`
here is that manifest; its `path` is the host binary as the browser sees it.
The Flatpak app cannot write into `~/.mozilla`, so it offers the resolved
manifest and the one command that writes it, and the install button opens the
signed XPI. Both are user actions by design.

## Tests

```
cc -O2 -Wall -Wextra -Werror -o /tmp/outerlock-zen-host outerlock-zen-host.c
python3 test/host-protocol.py /tmp/outerlock-zen-host
```
