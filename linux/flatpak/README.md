# Outerlock Flatpak (Linux x86_64)

The package reads the server lock state and publishes a private, persistent rule snapshot for compatible host readers. It runs without an Outerlock systemd user service or a host command bridge. It does not install host consumers or verify that the PC applied the rules.

## Install and update the desktop app

Flatpak is the supported desktop channel. Install from the official ref:

```sh
flatpak install --system https://flatpak.postica.app/outerlock.flatpakref
flatpak update --system dev.rycont.Outerlock
```

On numbered releases, `flatpak run dev.rycont.Outerlock --version` shows the same number as the Android release and the Flatpak package details. Keep `master` as the update channel; the number identifies the release, not a different branch.

### Moving an existing tar installation

The old app does not convert itself to Flatpak. When the legacy listing is retired it simply stops finding new tar updates. Install Flatpak first, keep a backup of the previous app and its settings, and use a normal locked period to move over. Before starting Flatpak, exit or stop the old app so two instances do not write rules at the same time. Do not permanently disable the old service, remove its files, or change an existing system loader entry until you verify the Flatpak is signed in where needed, publishes fresh policy, and the host readers actually use it. Verify browser and host blocking and login startup. If a check fails, close Flatpak and restore the old service and its existing configuration. Do not add a second loader entry. See host integration below before switching any registered host hook. The existing tar listing and download stay available during migration. Once the switch is verified, `tooling/client-manifest.py --retire-legacy-desktop` can omit the old listing from the next authorized Android manifest update. It does not delete an old download.

## Build and run

On x86_64 Linux, use JDK 21 for Gradle and the desktop image; install the Java 17 toolchain and Android SDK needed by the repository's build, plus Flatpak, flatpak-builder and the Freedesktop 25.08 Platform and SDK. From the repository root:

```sh
(cd app && bash ./gradlew :shared:desktopTest :shared:createDistributable)
bash linux/flatpak/build-host-hook.sh "$PWD/out/host-hook" "$(git rev-parse HEAD)"
python3 linux/flatpak/release-metadata.py generate out/flatpak-release-metadata "$(git show -s --format=%ct HEAD)"
flatpak-builder --user --install --force-clean build-flatpak linux/flatpak/dev.rycont.Outerlock.yml
flatpak run dev.rycont.Outerlock
```

The embedded Java runtime needs no host JDK. The package uses Flatpak updates, not the app's native self-updater. The desktop UI needs X11 or XWayland. The first visible launch requests automatic background startup at graphical login through the XDG Background portal. On a fresh installation the desktop may show a permission dialog. The app remembers a grant or denial, leaves normal startup alone when the portal is unavailable, and does not add a separate host launcher, flag, or application toggle. If the user disables the app's autostart in their desktop settings, Outerlock does not override that choice. Closing the window hides it. The first new-version launch on a user’s D-Bus session bus owns `dev.rycont.Outerlock`; another normal launch on that bus raises its window and exits. The native and Flatpak builds share that owner when they use the same bus. Exit any older build before migrating, since older builds use separate file locks. Without the session bus, the new version does not start another enforcement loop. Pre-login boot, restart after a crash, and persistence after logout are outside this Flatpak flow.

## Passkey sign-in

Open **기록** in the app to display a new connection code. On the official Outerlock passkey page in a browser that can sign in, go to **폰·PC 연결 관리**, enter the code, check the desktop name, and approve the connection. Keep the app dialog open until sign-in finishes. The Flatpak uses libsecret and the desktop's Secret portal to store its login. On KDE this uses KWallet when the Secret portal is available. Unlock the desktop keyring if asked. Outerlock does not grant itself direct access to the host keyring, and has no plaintext fallback.

## Host integration, not automatic

The usual host policy directory (`<policy-dir>` below) is `~/.var/app/dev.rycont.Outerlock/data/outerlock-policy`; its `current` entry points to the active snapshot. The app retains the last known-good snapshot if a fetch is unavailable, malformed, or cannot be published. It does not treat an error as an unlock. `current` changes atomically, and the browser native reader selects one generation for both status and rules. Stopping or uninstalling the app will not publish a new decision; do not remove its data while relying on connected host consumers. A missing snapshot is not a verified lock.

- **Host preload (CLI and network):** the bundled `outerlockexec.so` uses the same existing system preload entry for both. It reads `<policy-dir>/current/outerlock.net-rules` by default for domain/program filtering in the hooked process (`getaddrinfo` and `connect`). It leaves the Firefox/Zen process tree alone: a browser enforces the page it navigates to through its extension, and filtering name resolution inside it also broke its own requests to unrelated hosts. It does not block URL paths, terminate established connections, or enforce traffic in processes where it is not loaded. Processes running the old library need to restart once to load the merged version; already-hooked processes read the current rule file on each matching call, without a restart for lock/unlock. This does not install a preload entry or require `OUTERLOCK_NET_RULES`.
- **Zen:** Use **Zen에 확장 설치** (Install in Zen) in the Outerlock window. Outerlock checks the official manifest and the exact Mozilla-signed XPI's SHA-256 and size, then opens the digest-bound HTTPS URL with the desktop's browser chooser. Choose Zen, then select **Add** in Zen. The browser downloads the same pinned package and handles the normal installation confirmation. Outerlock does not open the chooser until you press the install button. The extension reads `/locked` directly and needs no native reader or mounts.
- **vp/pnpm reaper:** when a new lock starts, the app posts a notification and writes a pending deadline five minutes out. A `vp` or `pnpm` process that the host hook was already loaded into reads that file, and if its own tool is still denied at the deadline it sends itself SIGTERM and then SIGKILL five seconds later, and records the end so the app can report it. The app never scans `/proc` and never signals another process: inside the Flatpak sandbox it cannot see host processes at all, so a process the hook never reached is left alone. The wait is an alarm inside that process, so it only exists where the hook exists. If the notification cannot be delivered the deadline is not set.
- **CLI:** the app atomically publishes `outerlock.exec-deny`, the final newline-delimited executable/script names from the authoritative `/locked` response. The launch filter (`linux/host-hook/outerlockexec.c`) in the same library checks this file at program start; it does not read the browser status file or an older per-tool cache. The default path is `<policy-dir>/current/outerlock.exec-deny`. The historical `.so` reads a different format and must not be pointed at this new policy. The Flatpak contains the host library as inert data, not an enrolled host filter. It does not install or preload the library, change the laptop, or terminate already-running programs. A missing or unreadable policy cannot enforce anything.

### The package does not automatically enroll the host hook

The payload targets ELF64 x86_64 processes using glibc. The build checks its glibc symbol floor, exact bytes, and manifest before upload. That does not check the host, prove safe handling of mixed ABIs, or make the unsigned bundle a signed host installation. Do not use a per-user Flatpak installation or an overridden app deployment as a system loader source.

The system installation's `x86_64/master/active` link is maintained by Flatpak. Closing the app does not remove it. Updating or rolling back the ref can change the bytes it resolves to; uninstalling the ref can remove the link even while a separate host registration remains. The sandbox cannot verify the root ownership and write permissions of the full host directory chain or observe the host loader's behavior. For the standard x86_64/master system layout and a matching bundled hook, the startup panel shows the fixed entry as conditional manual guidance only after a read-only selection confirms it is absent and finds no other Outerlock hook entry. If the file cannot be selected or checked, absence is not established and the line stays hidden. If you confirm `/etc/ld.so.preload` is missing, create it from a host terminal as root with the non-overwriting command shown in the app, then select it. If the file already exists, select it without running the command. The app cannot verify that the file is missing. If you find another hook entry, check it first rather than adding a second one. Confirm the host library, root ownership and non-writable ancestors, and ABI compatibility on the host first. No line is offered for user installations, alternate installation roots, overrides or unverified mounted payloads. The startup panel can ask you to select the host configuration file through a compatible Documents portal. It checks for the exact fixed system-ref entry, not a same-named library elsewhere. A chooser readback checks the selected file at that moment. The app remembers a successful registration match and rechecks the same document on launch if the chooser grant is still available; otherwise it shows the last successful check. A newly verified match hides the card; it stays available if the app needs a check or another action. A past match never authorizes new registration guidance. If you enrolled the host hook, remove the independent loader reference and verify it is gone before uninstalling or changing to an unverified deployment. Do not add a reference based on the app display or bundle alone.

## Private Actions artifact

For a private artifact only, manually dispatch **Outerlock Flatpak** on `main` with `verify_only` enabled. Pushes that touch the desktop or Flatpak paths otherwise trigger the signed release workflow. It runs desktop tests, builds an unsigned x86_64 Flatpak, checks the bundle, and uploads it in a single signed-in GitHub artifact download. The Actions summary carries the SHA-256 of the `.flatpak` inside the ZIP and exact embedded hook metadata from the reviewed build. The artifact expires after seven days. This does not sign Android, create a GitHub Release, publish an update, or configure a laptop.
