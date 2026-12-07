//! Local single-owner journal. A successful commit is acknowledged only after sync_all.
//! Incomplete tails are reported and retained until explicit recovery approval.
use crate::{ApplyError, Board, Outcome, Point, Stroke, MAX_POINTS};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

const MAGIC: &[u8; 8] = b"UIBJNL01";
const HEADER: usize = 32;
const MAX_RECORD: usize = HEADER + MAX_POINTS * 16;
const MAX_FILE: u64 = 20_000_000;

#[derive(Debug)]
pub enum JournalError {
    Io(io::Error),
    InvalidRecord,
    Document(ApplyError),
    Capacity,
    Poisoned,
    IncompleteTail { valid_bytes: u64, file_bytes: u64 },
}

impl From<io::Error> for JournalError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

pub struct JournaledBoard {
    board: Board,
    file: File,
    bytes: u64,
    poisoned: bool,
}

impl JournaledBoard {
    /// OS-backed exclusive lock is retained for the lifetime of the journal.
    pub fn open(path: &Path) -> Result<Self, JournalError> {
        Self::open_inner(path, false)
    }

    /// Explicit approval to discard only a structurally incomplete final frame.
    /// A complete frame with invalid checksum or geometry is never discarded.
    pub fn recover_incomplete_tail(path: &Path) -> Result<Self, JournalError> {
        Self::open_inner(path, true)
    }

    fn open_inner(path: &Path, recover_tail: bool) -> Result<Self, JournalError> {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        file.try_lock().map_err(io::Error::from)?;
        let mut bytes = file.metadata()?.len();
        if bytes > MAX_FILE {
            return Err(JournalError::Capacity);
        }
        let mut board = Board::default();
        if bytes == 0 {
            file.write_all(MAGIC)?;
            file.sync_all()?;
            bytes = MAGIC.len() as u64;
        } else {
            let mut magic = [0; 8];
            file.read_exact(&mut magic)?;
            if &magic != MAGIC {
                return Err(JournalError::InvalidRecord);
            }
            let mut remaining = bytes - MAGIC.len() as u64;
            while remaining != 0 {
                if remaining < 8 {
                    bytes = incomplete_tail(&file, bytes, remaining, recover_tail)?;
                    break;
                }
                let mut header = [0; 8];
                file.read_exact(&mut header)?;
                let len = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
                let checksum = u32::from_le_bytes(header[4..].try_into().unwrap());
                if !(HEADER..=MAX_RECORD).contains(&len) {
                    return Err(JournalError::InvalidRecord);
                }
                if len as u64 > remaining - 8 {
                    bytes = incomplete_tail(&file, bytes, remaining, recover_tail)?;
                    break;
                }
                let mut payload = vec![0; len];
                file.read_exact(&mut payload)?;
                if crc32(&payload) != checksum {
                    return Err(JournalError::InvalidRecord);
                }
                board
                    .apply_stroke(decode(&payload)?)
                    .map_err(JournalError::Document)?;
                remaining -= 8 + len as u64;
            }
        }
        // A prior interrupted writer may have left complete but unsynced frames.
        // Do not acknowledge replayed data until it is synced by this owner.
        file.sync_all()?;
        Ok(Self {
            board,
            file,
            bytes,
            poisoned: false,
        })
    }

    pub fn board(&self) -> &Board {
        &self.board
    }

    pub fn commit(&mut self, stroke: Stroke) -> Result<Outcome, JournalError> {
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        if self
            .board
            .validate_stroke(&stroke)
            .map_err(JournalError::Document)?
            == Outcome::Duplicate
        {
            return Ok(Outcome::Duplicate);
        }
        let payload = encode(&stroke);
        let size = 8 + payload.len() as u64;
        if self.bytes + size > MAX_FILE {
            return Err(JournalError::Capacity);
        }
        let mut frame = Vec::with_capacity(size as usize);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&crc32(&payload).to_le_bytes());
        frame.extend_from_slice(&payload);
        if let Err(error) = self
            .file
            .seek(SeekFrom::Start(self.bytes))
            .and_then(|_| self.file.write_all(&frame))
            .and_then(|()| self.file.sync_all())
        {
            self.poisoned = true;
            return Err(JournalError::Io(error));
        }
        self.bytes += size;
        self.board
            .apply_stroke(stroke)
            .map_err(JournalError::Document)
    }
}

fn incomplete_tail(
    file: &File,
    file_bytes: u64,
    remaining: u64,
    approved: bool,
) -> Result<u64, JournalError> {
    let valid_bytes = file_bytes - remaining;
    if !approved {
        return Err(JournalError::IncompleteTail {
            valid_bytes,
            file_bytes,
        });
    }
    file.set_len(valid_bytes)?;
    file.sync_all()?;
    Ok(valid_bytes)
}

fn encode(stroke: &Stroke) -> Vec<u8> {
    let mut data = Vec::with_capacity(HEADER + stroke.points.len() * 16);
    data.extend_from_slice(&stroke.id.to_le_bytes());
    data.extend_from_slice(&stroke.rgba);
    data.extend_from_slice(&stroke.width.to_le_bytes());
    data.extend_from_slice(&(stroke.points.len() as u32).to_le_bytes());
    for point in &stroke.points {
        data.extend_from_slice(&point.x.to_le_bytes());
        data.extend_from_slice(&point.y.to_le_bytes());
    }
    data
}

fn decode(data: &[u8]) -> Result<Stroke, JournalError> {
    if data.len() < HEADER {
        return Err(JournalError::InvalidRecord);
    }
    let count = u32::from_le_bytes(data[28..32].try_into().unwrap()) as usize;
    if count == 0 || count > MAX_POINTS || data.len() != HEADER + count * 16 {
        return Err(JournalError::InvalidRecord);
    }
    let points = data[HEADER..]
        .as_chunks::<16>()
        .0
        .iter()
        .map(|pair| Point {
            x: f64::from_le_bytes(pair[..8].try_into().unwrap()),
            y: f64::from_le_bytes(pair[8..].try_into().unwrap()),
        })
        .collect();
    Ok(Stroke {
        id: u128::from_le_bytes(data[..16].try_into().unwrap()),
        rgba: data[16..20].try_into().unwrap(),
        width: f64::from_le_bytes(data[20..28].try_into().unwrap()),
        points,
    })
}

// Detect accidental corruption, not malicious tampering.
fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in data {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            let mask = 0u32.wrapping_sub(crc & 1);
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}
