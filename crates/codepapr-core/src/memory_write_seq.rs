//! Trusted project memory generations shared by desktop and CLI hosts.
//!
//! Read and update the generation while holding the project's memory lock.
//! Existing empty lock files have no previous generation.

use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::path::Path;

use rand::RngCore;
use sha2::{Digest, Sha256};

pub(crate) type MemoryGeneration = [u8; 16];

pub(crate) fn current(lock: &mut File) -> io::Result<MemoryGeneration> {
    let mut generation = MemoryGeneration::default();
    match lock.metadata()?.len() {
        0 => Ok(generation),
        len if len == generation.len() as u64 => {
            lock.rewind()?;
            lock.read_exact(&mut generation)?;
            Ok(generation)
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid project memory generation",
        )),
    }
}

pub(crate) fn note_trusted_memory_write(lock: &mut File) -> io::Result<MemoryGeneration> {
    let mut generation = MemoryGeneration::default();
    rand::rngs::OsRng
        .try_fill_bytes(&mut generation)
        .map_err(io::Error::other)?;
    lock.rewind()?;
    lock.write_all(&generation)?;
    lock.set_len(generation.len() as u64)?;
    Ok(generation)
}

pub(crate) fn revision(
    workspace: &Path,
    generation: MemoryGeneration,
    bytes: Option<&[u8]>,
) -> String {
    let path = workspace.as_os_str().as_encoded_bytes();
    let mut hash = Sha256::new();
    hash.update(b"CodePapr project memory revision v1");
    hash.update((path.len() as u64).to_le_bytes());
    hash.update(path);
    hash.update(generation);
    hash.update([u8::from(bytes.is_some())]);
    if let Some(bytes) = bytes {
        hash.update(bytes);
    }
    format!("{:x}", hash.finalize())
}
