//! Install as `outerlock`; the R2 artifact is the separate Slint ELF.
use outerlock_hot_update::{Error, Feed, Store, Target, Trust, VerifiedArtifact, build_trust};
use std::{
    env, fs,
    io::Read,
    os::fd::AsRawFd,
    os::unix::{net::UnixStream, process::CommandExt},
    path::PathBuf,
    process::{Child, Command, ExitCode},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const READY_FD: libc::c_int = 198;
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
    {
        return Ok(());
    }
    feed.stage(store, trust, &manifest)?;
    store.queue_trial(trust, &manifest)?;
    Ok(())
}

fn command(artifact: &VerifiedArtifact) -> Command {
    // The descriptor is held by `artifact` until after `spawn`/`exec`, so the
    // kernel resolves the ELF from the verified inode even if its name moved.
    let path = format!("/proc/self/fd/{}", artifact.fd());
    let mut command = Command::new(path);
    command.arg0("outerlock");
    command.env_remove("OUTERLOCK_BOOTSTRAP_READY_FD");
    command
}

fn run_trial(artifact: &VerifiedArtifact) -> Result<(Child, bool), Error> {
    let (mut listener, writer) = UnixStream::pair()?;
    listener.set_read_timeout(Some(Duration::from_secs(12)))?;
    let writer_fd = writer.as_raw_fd();
    let mut cmd = command(artifact);
    cmd.env("OUTERLOCK_BOOTSTRAP_READY_FD", READY_FD.to_string());
    // The child only inherits the narrowly scoped ready endpoint, not a writeable artifact.
    unsafe {
        cmd.pre_exec(move || {
            if writer_fd == READY_FD {
                if libc::fcntl(READY_FD, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            } else if libc::dup2(writer_fd, READY_FD) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    drop(writer);
    let mut byte = [0];
    let ready = listener.read_exact(&mut byte).is_ok() && byte == [b'R'];
    Ok((child, ready))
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
    let first = store.open_active(&trust)?.is_none();
    let mut candidate = store.take_trial(&trust).unwrap_or(None);
    if first && candidate.is_none() {
        stage_update(&store, &trust)?;
        candidate = store.take_trial(&trust)?;
    }
    if let Some((manifest, candidate)) = candidate {
        match run_trial(&candidate) {
            Ok((mut child, true)) => {
                if let Err(error) = store.commit(&trust, &manifest) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error);
                }
                let code = child.wait()?.code().unwrap_or(1);
                return Ok(ExitCode::from(u8::try_from(code).unwrap_or(1)));
            }
            Ok((mut child, false)) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            Err(_) => (),
        }
    }
    let active = store.open_active(&trust)?.ok_or(Error::BadArtifact)?;
    let mut child = command(&active).spawn()?;
    // Stage for the next normal restart without delaying an app that already has
    // a working version. Offline/failed checks leave it untouched.
    let update = std::thread::spawn(move || {
        let _ = stage_update(&store, &trust);
    });
    let result = child.wait()?.code().unwrap_or(1);
    // Don't hold an already closed window open while an offline check times out.
    drop(update);
    Ok(ExitCode::from(u8::try_from(result).unwrap_or(1)))
}

fn main() -> ExitCode {
    run().unwrap_or_else(|error| {
        eprintln!("{error}");
        ExitCode::FAILURE
    })
}
