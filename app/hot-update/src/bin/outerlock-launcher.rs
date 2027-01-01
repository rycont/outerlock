//! Install as `outerlock`; the R2 artifact is the separate Slint ELF.
use outerlock_hot_update::{Error, Feed, Store, Target, Trust, VerifiedArtifact, build_trust};
use std::{
    env, fs,
    os::unix::process::CommandExt,
    path::PathBuf,
    process::{Command, ExitCode},
    time::{SystemTime, UNIX_EPOCH},
};

const LAUNCHER_ABI: u32 = 1;

fn store() -> Result<Store, Error> {
    let root = env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .ok_or(Error::BadArtifact)?;
    if !root.is_absolute() {
        return Err(Error::BadArtifact);
    }
    fs::create_dir_all(&root)?;
    Store::new(&root.join("outerlock-runtimes-v1"))
}

fn stage_update(store: &Store, trust: &Trust) -> Result<(), Error> {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Stale)?
        .as_secs();
    let feed = Feed::default();
    let manifest = feed.fetch(trust, time)?;
    if store
        .open_active(trust)?
        .is_some_and(|active| active.sequence() >= manifest.sequence())
        || store.bad_sequence() == Some(manifest.sequence())
    {
        return Ok(());
    }
    feed.stage(store, trust, &manifest)?;
    Ok(())
}

/// Adopt a downloaded release, then make sure something can run.
fn settle(store: &Store, trust: &Trust) -> Result<(), Error> {
    if let Some(pending) = store.staged(trust)? {
        store.promote(trust, &pending)?;
    }
    if store.open_active(trust)?.is_none() {
        stage_update(store, trust)?;
        if let Some(pending) = store.staged(trust)? {
            store.promote(trust, &pending)?;
        }
    }
    Ok(())
}

fn command(artifact: &VerifiedArtifact) -> Command {
    // The descriptor is held by `artifact` until after `spawn`/`exec`, so the
    // kernel resolves the ELF from the verified inode even if its name moved.
    let path = format!("/proc/self/fd/{}", artifact.fd());
    let mut command = Command::new(path);
    command.arg0("outerlock");
    command.env_remove("OUTERLOCK_BOOTSTRAP_READY_FD");
    // The app says what it is running from this, and it is the only process
    // that knows which release it started.
    command.env("OUTERLOCK_RUNTIME_SEQUENCE", artifact.sequence().to_string());
    command
}

fn run() -> Result<ExitCode, Error> {
    let store = store()?;
    let trust = build_trust(Target::LinuxX86_64, "dev.rycont.Outerlock", LAUNCHER_ABI)?;
    if let Some(url) = env::args_os().nth(1) {
        // A browser callback must never start an update or a fresh login.
        if !url
            .as_encoded_bytes()
            .starts_with(b"outerlock://auth#response=")
        {
            return Err(Error::BadArtifact);
        }
        let active = store.open_active(&trust)?.ok_or(Error::BadArtifact)?;
        return Err(command(&active).arg(url).exec().into());
    }
    settle(&store, &trust)?;
    let active = store.open_active(&trust)?.ok_or(Error::BadArtifact)?;
    let mut child = command(&active).spawn()?;
    // Stage for the next normal restart without delaying an app that already has
    // a working version. Offline/failed checks leave it untouched.
    let next = store.clone();
    let next_trust = trust.clone();
    let update = std::thread::spawn(move || {
        let _ = stage_update(&next, &next_trust);
    });
    let status = child.wait()?;
    // Don't hold an already closed window open while an offline check times out.
    drop(update);
    // A runtime the kernel killed crashed: mark it bad so the next start runs the
    // release it replaced instead.
    if status.code().is_none() {
        let _ = store.demote(&trust);
    }
    Ok(ExitCode::from(
        u8::try_from(status.code().unwrap_or(1)).unwrap_or(1),
    ))
}

fn main() -> ExitCode {
    run().unwrap_or_else(|error| {
        eprintln!("{error}");
        ExitCode::FAILURE
    })
}
