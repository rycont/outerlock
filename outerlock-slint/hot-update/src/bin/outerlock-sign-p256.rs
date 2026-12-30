//! Offline signing helper for the CI release producer. No key material is printed.
use outerlock_hot_update::SIGNING_CONTEXT;
use p256::{
    ecdsa::{Signature, SigningKey, signature::Signer},
    pkcs8::DecodePrivateKey,
};
use std::{
    env, fs,
    io::{self, Write},
    path::PathBuf,
    process::ExitCode,
};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<PathBuf> = env::args_os().skip(1).map(PathBuf::from).collect();
    let [key_file, payload_file] = args.as_slice() else {
        return Err(
            io::Error::other("expected private PKCS#8 PEM and manifest payload paths").into(),
        );
    };
    let key = SigningKey::read_pkcs8_pem_file(key_file)?;
    let payload = fs::read(payload_file)?;
    if payload.is_empty() || payload.len() > 4096 {
        return Err(io::Error::other("manifest payload size is invalid").into());
    }
    // RustCrypto's Signer for P-256 uses SHA-256 and RFC 6979 deterministic signing.
    let signature: Signature = key.try_sign(&[SIGNING_CONTEXT, payload.as_slice()].concat())?;
    io::stdout()
        .lock()
        .write_all(signature.to_der().as_bytes())?;
    Ok(())
}

fn main() -> ExitCode {
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("P-256 manifest signing failed");
        ExitCode::FAILURE
    }
}
