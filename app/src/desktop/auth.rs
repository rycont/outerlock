//! Linux protocol-handler invocations forward to the active login only.
use crate::{
    api::Error,
    controller::Command,
    passkey::{self, BrowserResult, LoginAttempt},
};
use std::{
    env, fs,
    io::{Read, Write},
    net::Shutdown,
    os::unix::{
        fs::MetadataExt,
        net::{UnixListener, UnixStream},
    },
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::Sender,
    },
    thread,
    time::{Duration, Instant},
};

fn socket_path(flow: &str) -> Result<PathBuf, Error> {
    let runtime = PathBuf::from(env::var_os("XDG_RUNTIME_DIR").ok_or(Error::Store)?);
    let info = fs::symlink_metadata(&runtime).map_err(|_| Error::Store)?;
    let uid = fs::metadata("/proc/self").map_err(|_| Error::Store)?.uid();
    if !runtime.is_absolute() || !info.is_dir() || info.uid() != uid || info.mode() & 0o077 != 0 {
        return Err(Error::Store);
    }
    let name = passkey::flow_tag(flow);
    Ok(runtime.join(format!("outerlock-auth-{}", &name[..24])))
}

struct SocketFile(PathBuf);
impl Drop for SocketFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn listen(
    attempt: &LoginAttempt,
    commands: Sender<Command>,
    cancelled: Arc<AtomicBool>,
) -> Result<thread::JoinHandle<()>, Error> {
    let flow = attempt.flow_id().to_owned();
    let path = socket_path(&flow)?;
    let listener = UnixListener::bind(&path).map_err(|_| Error::Store)?;
    let socket = SocketFile(path);
    listener.set_nonblocking(true).map_err(|_| Error::Store)?;
    let expires = attempt.expires();
    Ok(thread::spawn(move || {
        let _socket = socket;
        while !cancelled.load(Ordering::Acquire) && Instant::now() < expires {
            let (stream, _) = match listener.accept() {
                Ok(connection) => connection,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(35));
                    continue;
                }
                Err(_) => break,
            };
            let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
            let mut input = String::new();
            if stream
                .take((passkey::MAX_CALLBACK + 1) as u64)
                .read_to_string(&mut input)
                .is_ok()
                && let Ok(result) = BrowserResult::parse(&input)
                && result.flow_id == flow
                && commands.send(Command::AuthResult(result)).is_err()
            {
                break;
            }
        }
    }))
}

pub fn deliver(url: &str) -> Result<(), Error> {
    let result = BrowserResult::parse(url)?;
    let mut stream =
        UnixStream::connect(socket_path(&result.flow_id)?).map_err(|_| Error::Store)?;
    stream
        .set_write_timeout(Some(Duration::from_secs(1)))
        .map_err(|_| Error::Store)?;
    stream.write_all(url.as_bytes()).map_err(|_| Error::Store)?;
    stream.shutdown(Shutdown::Write).map_err(|_| Error::Store)
}
