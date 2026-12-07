//! Bounded framing over a reliable ordered byte stream.
//! This is not a TLS implementation; never expose raw streams to untrusted networks.
use std::io::{self, Read, Write};

pub const MAX_FRAME: usize = 300_000;

pub fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.is_empty() || payload.len() > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "frame size"));
    }
    writer.write_all(&(payload.len() as u32).to_be_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut prefix = [0; 4];
    loop {
        match reader.read(&mut prefix[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    reader.read_exact(&mut prefix[1..])?;
    let len = u32::from_be_bytes(prefix) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame size"));
    }
    let mut payload = vec![0; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

use crate::runtime::{RoomRuntime, RuntimeError};
use crate::session::Grant;

#[derive(Debug)]
pub enum ExchangeError {
    Io(io::Error),
    Runtime(RuntimeError),
}

/// Drive a single message from an already authenticated, room-bound stream.
/// The caller supplies trusted monotonic time and must close on error.
/// No socket listener or implicit plaintext fallback is created here.
pub fn exchange<S: Read + Write>(
    stream: &mut S,
    room: &mut RoomRuntime,
    grant: Grant,
    now_ms: u64,
) -> Result<bool, ExchangeError> {
    let Some(payload) = read_frame(stream).map_err(ExchangeError::Io)? else {
        return Ok(false);
    };
    if let Some(response) = room
        .receive(grant, &payload, now_ms)
        .map_err(ExchangeError::Runtime)?
    {
        write_frame(stream, &response).map_err(ExchangeError::Io)?;
    }
    Ok(true)
}
