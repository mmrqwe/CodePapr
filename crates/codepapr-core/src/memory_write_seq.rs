//! Trusted project memory generations shared by desktop and CLI hosts.
//!
//! Read and update the generation while holding the project's memory lock.
//! Existing empty lock files have no previous generation.

use std::fs::File;
use std::io::{self, Read, Seek, Write};

use rand::RngCore;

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

pub(crate) fn note_trusted_memory_write(lock: &mut File) -> io::Result<()> {
    let mut generation = MemoryGeneration::default();
    rand::rngs::OsRng
        .try_fill_bytes(&mut generation)
        .map_err(io::Error::other)?;
    lock.rewind()?;
    lock.write_all(&generation)?;
    lock.set_len(generation.len() as u64)
}
