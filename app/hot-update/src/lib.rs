//! Verification and atomic staging for app-owned updates. No production key is embedded here.
#![deny(unsafe_code)]
#[cfg(all(target_os = "android", feature = "android-shell", feature = "network"))]
#[allow(unsafe_code)]
mod android_shell;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::{
    ecdsa::{Signature, VerifyingKey, signature::Verifier},
    pkcs8::DecodePublicKey,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        io::AsRawFd,
    },
    time::{SystemTime, UNIX_EPOCH},
    path::{Path, PathBuf},
};

pub const SIGNING_CONTEXT: &[u8] = b"Outerlock runtime release manifest v2\0";
#[cfg(not(feature = "android-diagnostic"))]
const ORIGIN: &str = "https://outerlock.rycont.workers.dev";
// Both test routes terminate at the same fixture server. Neither route is
// compiled into production. Host-only fixtures use ordinary loopback.
#[cfg(feature = "android-diagnostic")]
const ORIGIN: &str = "http://127.0.0.1:8765";
#[cfg(all(feature = "android-diagnostic", target_os = "android"))]
const EMULATOR_HOST_ALIAS: &str = "http://10.0.2.2:8765";
const MAX_ENVELOPE: usize = 8192;
const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FEED_TTL: u64 = 31 * 24 * 3600;
const ACTIVE: &str = "active-v1.json";
const PENDING: &str = "pending-v1.json";
const TRIAL: &str = "trial-v1.json";
const PREVIOUS: &str = "previous-v1.json";
const STATE: &str = "state-v1.json";

/// Local bookkeeping. Not signed: it only records what this device observed.
#[derive(Serialize, Deserialize)]
struct SlotState {
    /// When the active release was promoted, in milliseconds. A crash older than
    /// this belongs to the release that ran before it.
    promoted_at_ms: u64,
    /// The release number that crashed and must not be staged again.
    #[serde(default)]
    bad_sequence: Option<u64>,
}

#[derive(Debug)]
pub enum Error {
    BadManifest,
    BadSignature,
    WrongTarget,
    Stale,
    BadArtifact,
    Io(io::Error),
    Network,
}
impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Outerlock runtime update: {self:?}")
    }
}
impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Target {
    #[serde(rename = "android-arm64")]
    AndroidArm64,
    #[serde(rename = "android-shell-apk")]
    AndroidShellApk,
    #[cfg(feature = "android-diagnostic")]
    #[serde(rename = "android-x86_64-diagnostic")]
    AndroidX86Diagnostic,
    #[serde(rename = "linux-x86_64")]
    LinuxX86_64,
}
impl Target {
    pub fn channel(self) -> &'static str {
        match self {
            Self::AndroidArm64 => "android-runtime",
            Self::AndroidShellApk => "android-shell",
            #[cfg(feature = "android-diagnostic")]
            Self::AndroidX86Diagnostic => "android-emulator-runtime",
            Self::LinuxX86_64 => "linux-runtime",
        }
    }
    /// The key this target uses inside one release document.
    pub fn key(self) -> &'static str {
        match self {
            Self::AndroidArm64 => "android-arm64",
            Self::AndroidShellApk => "android-shell-apk",
            #[cfg(feature = "android-diagnostic")]
            Self::AndroidX86Diagnostic => "android-x86_64-diagnostic",
            Self::LinuxX86_64 => "linux-x86_64",
        }
    }
    pub fn manifest_url(self) -> String {
        self.manifest_url_at(ORIGIN)
    }
    /// Every platform reads the same release document; the entry inside names
    /// the artifact for this target.
    fn manifest_url_at(self, origin: &str) -> String {
        format!("{origin}/releases/version/current.json")
    }
    fn elf_machine(self) -> u16 {
        match self {
            Self::AndroidArm64 => 183,
            Self::AndroidShellApk => 0,
            Self::LinuxX86_64 => 62,
            #[cfg(feature = "android-diagnostic")]
            Self::AndroidX86Diagnostic => 62,
        }
    }
    fn is_shared_library(self) -> bool {
        !matches!(self, Self::LinuxX86_64 | Self::AndroidShellApk)
    }
    fn exec_mode(self) -> u32 {
        match self {
            Self::AndroidArm64 | Self::AndroidShellApk => 0o400,
            Self::LinuxX86_64 => 0o500,
            #[cfg(feature = "android-diagnostic")]
            Self::AndroidX86Diagnostic => 0o400,
        }
    }
}

/// Construct this only from values pinned in the APK/launcher. No runtime or feed can select the key.
#[derive(Clone)]
pub struct Trust {
    pub target: Target,
    pub package: &'static str,
    pub shell_abi: u32,
    pub public_key: VerifyingKey,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    manifest: String,
    signature: String,
}
/// One signed document names every platform's artifact. The store and loader
/// only ever see the resolved [`Manifest`] for this target.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReleaseDoc {
    version: u8,
    issued_at: u64,
    expires_at: u64,
    platforms: std::collections::BTreeMap<String, PlatformEntry>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlatformEntry {
    sequence: u64,
    package: String,
    shell_abi: u32,
    path: String,
    size: u64,
    sha256: String,
}
/// The entry this process may run, resolved from the verified document.
#[derive(Clone, Debug)]
struct Manifest {
    sequence: u64,
    target: Target,
    size: u64,
    sha256: String,
    issued_at: u64,
    expires_at: u64,
    path: String,
}

/// Only the verified value can name an artifact. No network-supplied URLs or redirects are allowed.
pub struct VerifiedManifest {
    manifest: Manifest,
    envelope: Vec<u8>,
}
impl VerifiedManifest {
    pub fn sequence(&self) -> u64 {
        self.manifest.sequence
    }
    pub fn artifact_name(&self) -> String {
        self.manifest
            .path
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_owned()
    }
    pub fn artifact_url(&self) -> String {
        self.artifact_url_at(ORIGIN)
    }
    fn artifact_url_at(&self, origin: &str) -> String {
        format!("{origin}/releases/{}", self.manifest.path)
    }
    fn verify_file(&self, mut source: impl Read, mut copy: impl Write) -> Result<(), Error> {
        let m = &self.manifest;
        let mut digest = Sha256::new();
        let mut head = [0u8; 64];
        source
            .read_exact(&mut head)
            .map_err(|_| Error::BadArtifact)?;
        let elf_type = u16::from_le_bytes([head[16], head[17]]);
        let machine = u16::from_le_bytes([head[18], head[19]]);
        let valid_header = if m.target == Target::AndroidShellApk {
            &head[..4] == b"PK\x03\x04"
        } else {
            &head[..7] == b"\x7fELF\x02\x01\x01"
                && machine == m.target.elf_machine()
                && matches!(elf_type, 2 | 3)
                && (!m.target.is_shared_library() || elf_type == 3)
        };
        if !valid_header {
            return Err(Error::BadArtifact);
        }
        digest.update(head);
        copy.write_all(&head)?;
        let mut seen = head.len() as u64;
        let mut buf = [0u8; 64 * 1024];
        while seen < m.size {
            let take = (m.size - seen).min(buf.len() as u64) as usize;
            let n = source.read(&mut buf[..take])?;
            if n == 0 {
                return Err(Error::BadArtifact);
            }
            digest.update(&buf[..n]);
            copy.write_all(&buf[..n])?;
            seen += n as u64;
        }
        if source.read(&mut buf[..1])? != 0 || hex(&digest.finalize()) != m.sha256 {
            return Err(Error::BadArtifact);
        }
        Ok(())
    }
}

/// Construct trust from the launcher's authenticated source, not the feed.
pub fn trust_from_spki(
    target: Target,
    package: &'static str,
    shell_abi: u32,
    der: &[u8],
) -> Result<Trust, Error> {
    let public_key = VerifyingKey::from_public_key_der(der).map_err(|_| Error::BadSignature)?;
    Ok(Trust {
        target,
        package,
        shell_abi,
        public_key,
    })
}

/// Linux has no package signing API, so the release launcher pins the same
/// public key from the APK certificate at build time. This code is not built
/// into the Android shell.
#[cfg(not(target_os = "android"))]
pub fn build_trust(target: Target, package: &'static str, shell_abi: u32) -> Result<Trust, Error> {
    // Pinned from a committed file, not the build environment: a launcher built
    // without the variable used to fail every launch with BadSignature.
    let encoded = include_str!("../release-public-key.txt").trim();
    if encoded.is_empty() {
        return Err(Error::BadSignature);
    }
    let der = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| Error::BadSignature)?;
    trust_from_spki(target, package, shell_abi, &der)
}

impl Trust {
    fn verified(&self, bytes: &[u8]) -> Result<VerifiedManifest, Error> {
        if bytes.len() > MAX_ENVELOPE {
            return Err(Error::BadManifest);
        }
        let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| Error::BadManifest)?;
        let raw = URL_SAFE_NO_PAD
            .decode(envelope.manifest)
            .map_err(|_| Error::BadManifest)?;
        let signed = [SIGNING_CONTEXT, &raw].concat();
        let signature = URL_SAFE_NO_PAD
            .decode(envelope.signature)
            .map_err(|_| Error::BadSignature)?;
        let signature = Signature::from_der(&signature).map_err(|_| Error::BadSignature)?;
        self.public_key
            .verify(&signed, &signature)
            .map_err(|_| Error::BadSignature)?;
        let doc: ReleaseDoc = serde_json::from_slice(&raw).map_err(|_| Error::BadManifest)?;
        if doc.version != 3
            || doc.expires_at <= doc.issued_at
            || doc.expires_at - doc.issued_at > MAX_FEED_TTL
            || doc.platforms.is_empty()
            || doc.platforms.len() > 8
        {
            return Err(Error::BadManifest);
        }
        let target = self.target;
        let entry = doc
            .platforms
            .get(target.key())
            .ok_or(Error::WrongTarget)?;
        if entry.package != self.package || entry.shell_abi != self.shell_abi {
            return Err(Error::WrongTarget);
        }
        let max_bytes = if target == Target::AndroidShellApk {
            MAX_BYTES * 2
        } else {
            MAX_BYTES
        };
        let digest = &entry.sha256;
        let name = format!(
            "{}/outerlock-{}-{}{}",
            target.channel(),
            entry.sequence,
            digest,
            match target {
                Target::LinuxX86_64 => ".elf",
                Target::AndroidShellApk => ".apk",
                _ => ".so",
            }
        );
        if !(64..=max_bytes).contains(&entry.size)
            || digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || entry.path != name
        {
            return Err(Error::BadManifest);
        }
        Ok(VerifiedManifest {
            manifest: Manifest {
                sequence: entry.sequence,
                target,
                size: entry.size,
                sha256: digest.clone(),
                issued_at: doc.issued_at,
                expires_at: doc.expires_at,
                path: entry.path.clone(),
            },
            envelope: bytes.to_owned(),
        })
    }
    pub fn incoming(&self, bytes: &[u8], now_seconds: u64) -> Result<VerifiedManifest, Error> {
        let verified = self.verified(bytes)?;
        if verified.manifest.issued_at > now_seconds.saturating_add(300)
            || now_seconds >= verified.manifest.expires_at
        {
            return Err(Error::Stale);
        }
        Ok(verified)
    }
}

/// Holds the already verified inode, rather than a path that a loader could reopen later.
pub struct VerifiedArtifact {
    file: File,
    sequence: u64,
    sha256: String,
}
impl VerifiedArtifact {
    pub fn into_file(self) -> File {
        self.file
    }
    pub fn fd(&self) -> std::os::fd::RawFd {
        self.file.as_raw_fd()
    }
    pub fn sequence(&self) -> u64 {
        self.sequence
    }
    /// The digest the signed manifest states for these exact bytes.
    pub fn sha256(&self) -> &str {
        &self.sha256
    }
}

/// Writers are serialized; every process verifies again before loading.
/// The private app directory is created with mode 0700. A valid active marker is never
/// replaced until the new artifact and its signature are both complete and synced.
#[derive(Clone)]
pub struct Store {
    root: PathBuf,
}
impl Store {
    pub fn new(root: &Path) -> Result<Self, Error> {
        if !root.is_absolute() {
            return Err(Error::BadArtifact);
        }
        match fs::DirBuilder::new().mode(0o700).create(root) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        let metadata = fs::symlink_metadata(root)?;
        if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(Error::BadArtifact);
        }
        let store = Self {
            root: root.to_owned(),
        };
        store.forget_trial();
        Ok(store)
    }
    fn read_manifest(&self, trust: &Trust, slot: &str) -> Result<Option<VerifiedManifest>, Error> {
        let path = self.root.join(slot);
        let file = match File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let bytes = read_bounded(file, MAX_ENVELOPE)?;
        trust.verified(&bytes).map(Some)
    }
    fn active_manifest(&self, trust: &Trust) -> Result<Option<VerifiedManifest>, Error> {
        self.read_manifest(trust, ACTIVE)
    }
    fn write_manifest(&self, name: &str, manifest: &VerifiedManifest) -> Result<(), Error> {
        let (temp, mut file) = self.create_temp(0o400)?;
        file.write_all(&manifest.envelope)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp.0, self.root.join(name))?;
        File::open(&self.root)?.sync_all()?;
        Ok(())
    }
    /// The trial slot is gone: a release that was taken but never confirmed used to
    /// sit there forever and block its own release number. Nothing reads it now.
    fn forget_trial(&self) {
        let _ = fs::remove_file(self.root.join(TRIAL));
    }
    /// The release number that must not be staged again, because it crashed.
    pub fn bad_sequence(&self) -> Option<u64> {
        self.state().ok().and_then(|state| state.bad_sequence)
    }
    fn state(&self) -> Result<SlotState, Error> {
        let bytes = fs::read(self.root.join(STATE))?;
        serde_json::from_slice(&bytes).map_err(|_| Error::BadManifest)
    }
    fn write_state(&self, state: &SlotState) -> Result<(), Error> {
        let bytes = serde_json::to_vec(state).map_err(|_| Error::BadManifest)?;
        let (temp, mut file) = self.create_temp(0o600)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp.0, self.root.join(STATE))?;
        File::open(&self.root)?.sync_all()?;
        Ok(())
    }
    /// When the active release was promoted. Recorded, not inferred from a file
    /// time: the manifest is a rename of a temporary written earlier, and a crash
    /// between staging and promotion belongs to the release that ran before it.
    pub fn promoted_at_millis(&self) -> u64 {
        match self.state() {
            Ok(state) => state.promoted_at_ms,
            // No record yet, which is what the first start after an update sees.
            // The active manifest was written when it was committed back then.
            Err(_) => fs::metadata(self.root.join(ACTIVE))
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|since| since.as_millis() as u64)
                .unwrap_or(0),
        }
    }
    fn now_millis() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|since| since.as_millis() as u64)
            .unwrap_or(0)
    }
    /// A verified release waiting for the next start to adopt it.
    pub fn staged(&self, trust: &Trust) -> Result<Option<VerifiedManifest>, Error> {
        let _lock = self.lock()?;
        let Some(pending) = self.read_manifest(trust, PENDING)? else {
            return Ok(None);
        };
        if let Some(active) = self.active_manifest(trust)?
            && active.sequence() >= pending.sequence()
        {
            // Older than what already runs: it can never be adopted.
            let _ = fs::remove_file(self.root.join(PENDING));
            return Ok(None);
        }
        if self.bad_sequence() == Some(pending.sequence()) {
            let _ = fs::remove_file(self.root.join(PENDING));
            return Ok(None);
        }
        Ok(Some(pending))
    }
    /// Mark a verified release as the one to run, keeping the previous one for a
    /// rollback. Refuses a release that already proved it crashes.
    pub fn promote(&self, trust: &Trust, signed: &VerifiedManifest) -> Result<(), Error> {
        let _lock = self.lock()?;
        let incoming = trust.verified(&signed.envelope)?;
        if self.bad_sequence() == Some(incoming.sequence()) {
            return Err(Error::Stale);
        }
        if let Some(current) = self.active_manifest(trust)?
            && (current.sequence() > incoming.sequence()
                || (current.sequence() == incoming.sequence()
                    && current.manifest.sha256 != incoming.manifest.sha256))
        {
            return Err(Error::Stale);
        }
        self.open(&incoming)?;
        if let Some(current) = self.active_manifest(trust)?
            && current.sequence() != incoming.sequence()
        {
            self.write_manifest(PREVIOUS, &current)?;
        }
        self.write_manifest(ACTIVE, &incoming)?;
        self.write_state(&SlotState {
            promoted_at_ms: Self::now_millis(),
            bad_sequence: self.bad_sequence(),
        })?;
        let _ = fs::remove_file(self.root.join(PENDING));
        Ok(())
    }
    /// The active release crashed before it ever showed a window: mark it bad and
    /// run the previous one instead. Returns false when there is nothing to fall
    /// back to, in which case the active release stays.
    pub fn demote(&self, trust: &Trust) -> Result<bool, Error> {
        let _lock = self.lock()?;
        let Some(active) = self.active_manifest(trust)? else {
            return Ok(false);
        };
        let Some(previous) = self.read_manifest(trust, PREVIOUS)? else {
            return Ok(false);
        };
        self.open(&previous)?;
        self.write_manifest(ACTIVE, &previous)?;
        self.write_state(&SlotState {
            promoted_at_ms: Self::now_millis(),
            bad_sequence: Some(active.sequence()),
        })?;
        let _ = fs::remove_file(self.root.join(PREVIOUS));
        Ok(true)
    }
    pub fn open_active(&self, trust: &Trust) -> Result<Option<VerifiedArtifact>, Error> {
        self.active_manifest(trust)?
            .map(|manifest| self.open(&manifest))
            .transpose()
    }
    pub fn stage(
        &self,
        trust: &Trust,
        incoming: &VerifiedManifest,
        body: impl Read,
    ) -> Result<VerifiedArtifact, Error> {
        let _lock = self.lock()?;
        let incoming = trust.verified(&incoming.envelope)?;
        if self.bad_sequence() == Some(incoming.sequence()) {
            return Err(Error::Stale);
        }
        if let Some(current) = self.active_manifest(trust)? {
            if incoming.sequence() < current.sequence()
                || (incoming.sequence() == current.sequence()
                    && incoming.manifest.sha256 != current.manifest.sha256)
            {
                return Err(Error::Stale);
            }
            if incoming.sequence() == current.sequence()
                && let Ok(artifact) = self.open(&current)
            {
                return Ok(artifact);
            }
        }
        let target = self.root.join(incoming.artifact_name());
        if self.open(&incoming).is_err() {
            let (temp, mut file) = self.create_temp(incoming.manifest.target.exec_mode())?;
            incoming.verify_file(body, &mut file)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp.0, &target)?;
            File::open(&self.root)?.sync_all()?;
            self.write_manifest(PENDING, &incoming)?;
        }
        self.open(&incoming)
    }
    fn lock(&self) -> Result<File, Error> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(self.root.join("writer.lock"))?;
        #[cfg(target_os = "android")]
        lock_android_file(&file)?;
        #[cfg(not(target_os = "android"))]
        file.lock()?;
        Ok(file)
    }
    fn open(&self, manifest: &VerifiedManifest) -> Result<VerifiedArtifact, Error> {
        let path = self.root.join(manifest.artifact_name());
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.permissions().mode() & 0o777 != manifest.manifest.target.exec_mode()
            || metadata.len() != manifest.manifest.size
        {
            return Err(Error::BadArtifact);
        }
        let mut file = File::open(&path)?;
        let opened = file.metadata()?;
        if opened.ino() != metadata.ino() || opened.dev() != metadata.dev() {
            return Err(Error::BadArtifact);
        }
        manifest.verify_file(&mut file, io::sink())?;
        use std::io::{Seek, SeekFrom};
        file.seek(SeekFrom::Start(0))?;
        Ok(VerifiedArtifact {
            file,
            sequence: manifest.sequence(),
            sha256: manifest.manifest.sha256.clone(),
        })
    }
    fn create_temp(&self, mode: u32) -> Result<(Temporary, File), Error> {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|_| Error::BadArtifact)?;
        let path = self
            .root
            .join(format!(".staging-{}", URL_SAFE_NO_PAD.encode(random)));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&path)?;
        Ok((Temporary(path), file))
    }
}
// Rust's File::lock is unsupported on Android. Bionic exposes flock(2) on
// the supported Android APIs. Keep this descriptor open until the caller
// drops the guard: the same inode serializes threads and app processes, and
// the kernel releases the lock if the process dies. Never unlink the lock file.
#[cfg(any(target_os = "android", all(test, target_os = "linux")))]
fn lock_android_file(file: &File) -> io::Result<()> {
    loop {
        // The borrowed File owns a live descriptor throughout the call.
        #[allow(unsafe_code)]
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

use std::os::unix::fs::DirBuilderExt;
struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut text = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut text, "{b:02x}");
    }
    text
}

fn read_bounded(reader: impl Read, limit: usize) -> Result<Vec<u8>, Error> {
    let mut output = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut output)?;
    if output.len() > limit {
        return Err(Error::BadManifest);
    }
    Ok(output)
}

#[cfg(feature = "network")]
pub struct Feed {
    agent: ureq::Agent,
    #[cfg(all(feature = "android-diagnostic", target_os = "android"))]
    selected_origin: std::cell::Cell<&'static str>,
}
#[cfg(feature = "network")]
impl Default for Feed {
    fn default() -> Self {
        let builder = ureq::Agent::config_builder()
            .max_redirects(0)
            .timeout_global(Some(std::time::Duration::from_secs(45)));
        #[cfg(feature = "android-diagnostic")]
        let builder = builder
            .proxy(None)
            .timeout_connect(Some(std::time::Duration::from_secs(4)));
        Self {
            agent: builder.build().into(),
            #[cfg(all(feature = "android-diagnostic", target_os = "android"))]
            selected_origin: std::cell::Cell::new(ORIGIN),
        }
    }
}
#[cfg(feature = "network")]
impl Feed {
    fn connection_error(_error: ureq::Error) -> Error {
        #[cfg(all(feature = "android-diagnostic", target_os = "android"))]
        android_shell::diagnostic_note(format_args!("feed HTTP: {_error:?}"));
        Error::Network
    }

    pub fn fetch(&self, trust: &Trust, now_seconds: u64) -> Result<VerifiedManifest, Error> {
        let response = self.agent.get(trust.target.manifest_url()).call();
        #[cfg(all(feature = "android-diagnostic", target_os = "android"))]
        let (response, selected) = match response {
            Ok(response) => (Ok(response), ORIGIN),
            Err(
                error @ (ureq::Error::Io(_)
                | ureq::Error::ConnectionFailed
                | ureq::Error::Timeout(_)),
            ) => {
                android_shell::diagnostic_note(format_args!(
                    "adb reverse transport: {error:?}; trying emulator host alias"
                ));
                (
                    self.agent
                        .get(trust.target.manifest_url_at(EMULATOR_HOST_ALIAS))
                        .call(),
                    EMULATOR_HOST_ALIAS,
                )
            }
            Err(error) => (Err(error), ORIGIN),
        };
        let response = response.map_err(Self::connection_error)?;
        let verified = trust.incoming(
            &read_bounded(response.into_body().into_reader(), MAX_ENVELOPE)?,
            now_seconds,
        )?;
        #[cfg(all(feature = "android-diagnostic", target_os = "android"))]
        {
            self.selected_origin.set(selected);
            android_shell::diagnostic_note(format_args!("verified manifest transport: {selected}"));
        }
        Ok(verified)
    }
    pub fn stage(
        &self,
        store: &Store,
        trust: &Trust,
        manifest: &VerifiedManifest,
    ) -> Result<VerifiedArtifact, Error> {
        let manifest = trust.verified(&manifest.envelope)?;
        #[cfg(all(feature = "android-diagnostic", target_os = "android"))]
        let url = manifest.artifact_url_at(self.selected_origin.get());
        #[cfg(not(all(feature = "android-diagnostic", target_os = "android")))]
        let url = manifest.artifact_url();
        let mut response = self.agent.get(url).call().map_err(Self::connection_error)?;
        let body = response
            .body_mut()
            .with_config()
            .limit(manifest.manifest.size + 1)
            .reader();
        store.stage(trust, &manifest, body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{SigningKey, signature::Signer};
    use serde_json::{Value, json};

    const NOW: u64 = 10_000;
    fn fixture_key() -> SigningKey {
        SigningKey::from_slice(&[12; 32]).unwrap()
    }
    fn trust() -> Trust {
        Trust {
            target: Target::AndroidArm64,
            package: "test.outerlock",
            shell_abi: 1,
            public_key: *fixture_key().verifying_key(),
        }
    }
    fn fake_elf(target: Target, filler: u8) -> Vec<u8> {
        let mut image = vec![filler; 1024];
        image[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
        image[16..18].copy_from_slice(&3u16.to_le_bytes());
        image[18..20].copy_from_slice(&target.elf_machine().to_le_bytes());
        image
    }
    fn payload(sequence: u64, bytes: &[u8]) -> Value {
        let digest = hex(&Sha256::digest(bytes));
        json!({"version":3,
            "issued_at":NOW-10,"expires_at":NOW+10,
            "platforms":{"android-arm64":{"sequence":sequence,"package":"test.outerlock","shell_abi":1,
                "path":format!("android-runtime/outerlock-{sequence}-{digest}.so"),
                "size":bytes.len(),"sha256":digest}}})
    }
    fn sign(value: Value, key: SigningKey) -> Vec<u8> {
        let bytes = serde_json::to_vec(&value).unwrap();
        let signed = [SIGNING_CONTEXT, &bytes].concat();
        let signature: Signature = key.sign(&signed);
        serde_json::to_vec(&json!({"manifest": URL_SAFE_NO_PAD.encode(bytes),
            "signature":URL_SAFE_NO_PAD.encode(signature.to_der().as_bytes())}))
        .unwrap()
    }
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let mut bytes = [0u8; 16];
            getrandom::fill(&mut bytes).unwrap();
            Self(std::env::temp_dir().join(format!("outerlock-test-{}", hex(&bytes))))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn android_style_lock_excludes_independent_handles_until_guard_closes() {
        let fixture = Fixture::new();
        let store = Store::new(&fixture.0).unwrap();
        let path = store.root.join("writer.lock");
        let first = File::create(&path).unwrap();
        let next = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        lock_android_file(&first).unwrap();
        #[allow(unsafe_code)]
        let result = unsafe { libc::flock(next.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        assert_eq!(result, -1);
        assert_eq!(io::Error::last_os_error().kind(), io::ErrorKind::WouldBlock);
        drop(first);
        #[allow(unsafe_code)]
        let result = unsafe { libc::flock(next.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        assert_eq!(result, 0);
    }

    #[test]
    fn verifies_signature_expiry_target_and_compiled_floor_before_staging() {
        let trust = trust();
        let bytes = fake_elf(trust.target, 5);
        let valid = payload(4, &bytes);
        let good = sign(valid.clone(), fixture_key());
        assert!(trust.incoming(&good, NOW).is_ok());
        assert!(matches!(trust.incoming(&good, NOW + 10), Err(Error::Stale)));
        let unsigned = sign(valid.clone(), SigningKey::from_slice(&[13; 32]).unwrap());
        assert!(matches!(
            trust.incoming(&unsigned, NOW),
            Err(Error::BadSignature)
        ));
        let mut wrong_abi = valid.clone();
        wrong_abi["platforms"]["android-arm64"]["shell_abi"] = json!(2);
        assert!(matches!(
            trust.incoming(&sign(wrong_abi, fixture_key()), NOW),
            Err(Error::WrongTarget)
        ));
        let mut wrong_target = valid;
        let linux = wrong_target["platforms"]["android-arm64"].clone();
        wrong_target["platforms"] = json!({"linux-x86_64": linux});
        assert!(matches!(
            trust.incoming(&sign(wrong_target, fixture_key()), NOW),
            Err(Error::WrongTarget)
        ));
        // A manifest that has expired is refused; there is no compiled floor any more.
        let old = sign(payload(2, &bytes), fixture_key());
        assert!(matches!(trust.incoming(&old, NOW + 11), Err(Error::Stale)));
    }

    #[test]
    fn only_read_only_verified_inodes_can_be_staged_and_activation_retains_the_floor() {
        let fixture = Fixture::new();
        let store = Store::new(&fixture.0).unwrap();
        let trust = trust();
        let first = fake_elf(trust.target, 5);
        let manifest = trust
            .incoming(&sign(payload(4, &first), fixture_key()), NOW)
            .unwrap();
        assert!(store.open_active(&trust).unwrap().is_none());
        assert!(matches!(
            store.stage(&trust, &manifest, &first[..80]),
            Err(Error::BadArtifact)
        ));
        let mut altered = first.clone();
        altered[100] ^= 1;
        assert!(matches!(
            store.stage(&trust, &manifest, altered.as_slice()),
            Err(Error::BadArtifact)
        ));
        let mut trailing = first.clone();
        trailing.push(9);
        assert!(matches!(
            store.stage(&trust, &manifest, trailing.as_slice()),
            Err(Error::BadArtifact)
        ));
        let wrong_elf = fake_elf(Target::LinuxX86_64, 6);
        let wrong = trust
            .incoming(&sign(payload(5, &wrong_elf), fixture_key()), NOW)
            .unwrap();
        assert!(matches!(
            store.stage(&trust, &wrong, wrong_elf.as_slice()),
            Err(Error::BadArtifact)
        ));
        let candidate = store.stage(&trust, &manifest, first.as_slice()).unwrap();
        assert_eq!(candidate.sequence(), 4);
        assert!(store.open_active(&trust).unwrap().is_none());
        store.promote(&trust, &manifest).unwrap();
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 4);
        let next = fake_elf(trust.target, 9);
        let newer = trust
            .incoming(&sign(payload(5, &next), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &newer, next.as_slice()).unwrap();
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 4);
        store.promote(&trust, &newer).unwrap();
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 5);
        assert!(matches!(store.promote(&trust, &manifest), Err(Error::Stale)));
        let file = fixture.0.join(newer.artifact_name());
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(matches!(store.open_active(&trust), Err(Error::BadArtifact)));
        fs::write(&file, first).unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o400)).unwrap();
        assert!(matches!(store.open_active(&trust), Err(Error::BadArtifact)));
    }
    #[test]
    fn a_crashed_release_is_marked_bad_and_the_previous_one_runs() {
        let fixture = Fixture::new();
        let store = Store::new(&fixture.0).unwrap();
        let trust = trust();
        let base = fake_elf(trust.target, 1);
        let stable = trust
            .incoming(&sign(payload(4, &base), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &stable, base.as_slice()).unwrap();
        store.promote(&trust, &stable).unwrap();
        let next = fake_elf(trust.target, 2);
        let newer = trust
            .incoming(&sign(payload(5, &next), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &newer, next.as_slice()).unwrap();
        store.promote(&trust, &newer).unwrap();
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 5);
        assert!(store.demote(&trust).unwrap());
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 4);
        assert_eq!(store.bad_sequence(), Some(5));
        // The same release number is never staged or promoted again.
        assert!(matches!(
            store.stage(&trust, &newer, next.as_slice()),
            Err(Error::Stale)
        ));
        assert!(matches!(store.promote(&trust, &newer), Err(Error::Stale)));
        // A release with nothing to fall back to stays put.
        assert!(!store.demote(&trust).unwrap());
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 4);
    }
    #[test]
    fn the_promotion_time_is_the_moment_it_was_promoted_not_when_it_was_staged() {
        let fixture = Fixture::new();
        let store = Store::new(&fixture.0).unwrap();
        let trust = trust();
        let base = fake_elf(trust.target, 1);
        let stable = trust
            .incoming(&sign(payload(4, &base), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &stable, base.as_slice()).unwrap();
        store.promote(&trust, &stable).unwrap();
        // Staging the next release must not move the recorded time: a crash of the
        // release that runs now still belongs to it, not to the staged one.
        let before = store.promoted_at_millis();
        assert!(before > 0);
        std::thread::sleep(std::time::Duration::from_millis(5));
        let next = fake_elf(trust.target, 2);
        let newer = trust
            .incoming(&sign(payload(5, &next), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &newer, next.as_slice()).unwrap();
        assert_eq!(store.promoted_at_millis(), before);
        store.promote(&trust, &newer).unwrap();
        assert!(store.promoted_at_millis() > before);
    }

    #[test]
    fn a_staged_release_is_adopted_once_and_a_leftover_trial_blocks_nothing() {
        let fixture = Fixture::new();
        let store = Store::new(&fixture.0).unwrap();
        let trust = trust();
        let base = fake_elf(trust.target, 1);
        let stable = trust
            .incoming(&sign(payload(4, &base), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &stable, base.as_slice()).unwrap();
        store.promote(&trust, &stable).unwrap();
        // A trial file from the retired design is ignored and removed.
        fs::write(fixture.0.join(TRIAL), b"not a manifest").unwrap();
        let reopened = Store::new(&fixture.0).unwrap();
        assert!(!fixture.0.join(TRIAL).exists());
        assert!(reopened.staged(&trust).unwrap().is_none());
        let next = fake_elf(trust.target, 2);
        let newer = trust
            .incoming(&sign(payload(5, &next), fixture_key()), NOW)
            .unwrap();
        store.stage(&trust, &newer, next.as_slice()).unwrap();
        assert_eq!(store.staged(&trust).unwrap().unwrap().sequence(), 5);
        store.promote(&trust, &newer).unwrap();
        assert!(store.staged(&trust).unwrap().is_none());
        assert_eq!(store.open_active(&trust).unwrap().unwrap().sequence(), 5);
        assert!(store.promoted_at_millis() > 0);
    }
}
