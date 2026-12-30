# Outerlock runtime updates

R36 is the separate authentication baseline. The update shell does not change owner authentication, lock revision or legacy client endpoints.

## Transport and activation

- Android: install the small signed shell APK once. Android components and OS services stay in it, including NativeActivity, Credential Manager, Firebase/geofence/boot events, Shizuku's rish bridge, and the OS installer. A signed runtime `.so` supplies Rust app logic and Slint UI. It is selected on a new app process, never unloaded or swapped inside a running process. JNI dispatch and `ANativeActivity_onCreate` forward to the compatible runtime ABI. A background event cannot activate an untried candidate.
- Linux: install the signed-release launcher as `outerlock` with the desktop entry. The launcher starts the verified ELF from a read-only descriptor and stages updates for the next restart. A temporary readiness socket acknowledges successful window initialization. The browser callback only forwards to a running app; it neither checks for updates nor opens a new app.
- Trust: ECDSA P-256/SHA-256 verifies the exact payload bytes with domain separator `Outerlock runtime release manifest v2\0` and an ASN.1 DER signature. The Android shell (API 28+) takes exactly one current signer certificate from its own installed package via `SigningInfo`, extracts the SPKI, and rejects anything other than a P-256 key. It does not embed a manifest key or accept a key from the feed. Linux has no APK to inspect, so its launcher pins the SPKI of the same certificate at build time. Both compile in the nonzero minimum runtime sequence. After signed target, package, shell ABI, size, SHA-256, sequence and discovery freshness checks, a file is stored in a private app directory, read-only from creation. The exact inode is verified again and passed to Android's `android_dlopen_ext` or Linux's ELF loader. No valid runtime means no load.
- A new file is downloaded to a unique name, fsynced and atomically renamed. A pending release has one trial on restart. A failed/interrupted trial never overwrites the previous active marker and is not retried automatically under the same sequence. A later higher signed sequence can recover it. Once committed, stale versions are refused; an intentional rollback ships the older code at a new higher sequence. The readiness signal means application window initialization, not verified Shizuku enforcement, geofence, or emergency expiry recovery.
- If the shell itself needs replacement, the recovery screen checks the distinct signed APK feed. Android `PackageInstaller` enforces APK package identity, signature and user confirmation. This path does not bypass the lock policy or Android's installer permission. Its case with the Play Store blocked is not field-tested. Changes to manifest permissions or event types need a shell APK update.

## Paths and release staging

Install this source in `outerlock-slint/` of the existing repository and the two `.github/workflows/` files at repo root. They do not touch the legacy `/releases/manifest` catalog. The existing Worker serves the following new R2 namespaces without routing changes:

| Namespace | Signed current pointer | Immutable payload suffix |
| --- | --- | --- |
| `version` | `/releases/version/current.json` | document only |
| `android-runtime` | `/releases/android-runtime/manifest-v2.json` | `.so` |
| `linux-runtime` | `/releases/linux-runtime/manifest-v2.json` | `.elf` |
| `android-shell` | `/releases/android-shell/manifest-v2.json` | `.apk` |

A current client reads one document, `version/current.json`, which names every platform's artifact (sequence, package, shell ABI, path, size, SHA-256) in one signed envelope, and downloads that `.so`/`.elf`/`.apk` straight from its path. The three per-channel pointers stay published in the same format for shells installed before this document existed; both describe the same payloads.

`ci/sign-manifest.py` is the producer for the per-channel `{manifest, signature}` envelopes, and `ci/sign-version.py` assembles and signs the release document from them (all unpadded base64url). The producer uses RustCrypto P-256 signing with RFC 6979 deterministic nonce derivation. Binary names include sequence and full digest. Publication uses the official `cf` CLI with a Cloudflare REST API token for `outerlock-releases`. It checks all three current signed pointers and file hashes, uploads new immutable blobs, then reads each through the public Worker and verifies its SHA-256. It then uploads the release document (`version/v<sequence>.json` immutable, `version/current.json` current) and reads both back. Only after this does it recheck the current signed sequence before updating each pointer and read the new pointer back through the Worker. The runtime pointers move first and the shell pointer last, so a client that updates its shell still finds a runtime it can run. These writes are not conditional. The production workflow serializes its own runs and must be the sole writer for these three slots; no NAS or other publisher may write them. A partial promotion is possible across the independent slots if a later write or readback fails. Inspect each pointer before resuming. No legacy KV or R2 release key is written.

Android replacement is no longer exercised by a workflow. `ci/verify-emulator.sh` and its screen checks are gone with it: the emulator run covered the shell, the store and the bootstrap, and it is replaced by the local checks below plus the signed release build.

`Outerlock Slint release` runs three stages: tests (`cargo test --all-targets`, `cargo clippy -D warnings`), the per-platform compiles with signing, and the asset deploy. The output of a build-only dispatch includes the release artifacts; production R2 promotion is separately opted into with the `publish` input and the `outerlock-production` environment gate. The `shell` input decides whether the APK is built and published: `auto` builds it only when the commit touches `android/`, `hot-update/`, `ci/`, `Cargo.toml` or `build.rs`, and a runtime-only release publishes the runtime slots alone. The release checks that `apksigner` reports exactly one signer and its certificate SHA-256 matches `OUTERLOCK_ANDROID_CERT_SHA256`. The same PKCS#12 alias supplies the manifest key, and the build artifact contains its public certificate (`apk-signing-cert.pem`) for publisher verification. Before the first production publication, update Digital Asset Links and the Worker's native `android:apk-key-hash:` allowlist to accept this same certificate. The workflow does not change or validate the live passkey configuration. The first move from the old APK signer requires uninstalling the old app and installing the new shell; subsequent same-signer `.so` updates need no APK install. GitHub signing and R2 credentials remain deployment secrets; nothing here provisions them. Minimum sequence and APK version are deliberate inputs, not guessed from past releases.

## GitHub production environment

Secrets, set directly in GitHub (values never belong in chat):

- `OUTERLOCK_ANDROID_KEYSTORE_B64`, `OUTERLOCK_ANDROID_KEYSTORE_PASSWORD` (one new single-key EC `secp256r1` PKCS#12, same store/key password; no separate manifest key).
- `OUTERLOCK_ANDROID_GOOGLE_SERVICES_JSON_B64`, `OUTERLOCK_RISH_DEX_GZ_B64` (official and verified; the second is base64 of gzip-compressed DEX, with SHA-256 checked on the original DEX).
- `OUTERLOCK_CLOUDFLARE_API_TOKEN` (Cloudflare REST API token scoped to `Workers R2 Storage Bucket Item Write` on the release bucket). No S3 key pair is used.

Variables: `OUTERLOCK_ANDROID_KEY_ALIAS`, `OUTERLOCK_ANDROID_CERT_SHA256` (new APK signing certificate fingerprint as 64 lowercase hex characters), `OUTERLOCK_RUNTIME_MIN_SEQUENCE`, `OUTERLOCK_RISH_DEX_SHA256`, `OUTERLOCK_RUNTIME_R2_BUCKET`, `OUTERLOCK_R2_ACCOUNT_ID`.

## Local validation

`cargo test --locked --manifest-path hot-update/Cargo.toml --all-features` exercises signed feed validation, rejection of unsigned/expired/altered/wrong-platform data, exact read-only artifact checks, activation and monotonic sequence, and interruption recovery. An Android shell without a valid signed runtime and a built-in sequence floor cannot run a runtime. End-to-end emulator, real release signature, R2 delivery, Android process death/boot/Doze, phone geofence and Shizuku behavior must be reported separately.
