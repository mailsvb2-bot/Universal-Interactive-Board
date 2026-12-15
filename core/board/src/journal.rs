//! Local single-owner journal. A successful commit is acknowledged only after sync_all.
//! Incomplete tails are reported and retained until explicit recovery approval.
use crate::edit::Edit;
use crate::pages::PageEdit;
use crate::protocol::{
    decode, decode_edit, decode_page, encode, encode_edit, encode_page, HEADER, MAX_RECORD,
};
use crate::{ApplyError, Board, Outcome, Stroke};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

const MAGIC: &[u8; 8] = b"UIBJNL01";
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
    operations: Vec<(u128, usize)>,
    replacements: std::collections::BTreeMap<u128, crate::protocol::Replacement>,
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
        let mut operations = Vec::new();
        let mut replacements = std::collections::BTreeMap::new();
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
                if !(HEADER..=MAX_RECORD + 19).contains(&len) {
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
                if payload.len() % 16 == 5 && payload.get(16..24) == Some(b"UIBRPL01") {
                    let (texts, hides) = crate::protocol::decode_replacement(&payload)
                        .map_err(|_| JournalError::InvalidRecord)?;
                    let id = texts[0].id;
                    if board
                        .apply_ink_replacement(&texts, &hides)
                        .map_err(JournalError::Document)?
                        != Outcome::Applied
                    {
                        return Err(JournalError::InvalidRecord);
                    }
                    operations.push((id, 18 + payload.len()));
                    replacements.insert(id, (texts, hides));
                } else if payload.len() == crate::text::RECORD_SIZE {
                    let edit =
                        crate::text::decode(&payload).map_err(|_| JournalError::InvalidRecord)?;
                    let id = edit.id;
                    if board.apply_text(edit).map_err(JournalError::Document)? == Outcome::Applied {
                        operations.push((id, 18 + crate::text::RECORD_SIZE));
                    }
                } else if payload.len() >= HEADER + 35 && payload.len() % 16 == 3 {
                    let split = payload.len() - 19;
                    if payload[split..split + 3] != [8, 0, 0] {
                        return Err(JournalError::InvalidRecord);
                    }
                    let page = u128::from_le_bytes(payload[split + 3..].try_into().unwrap());
                    let stroke =
                        decode(&payload[..split]).map_err(|_| JournalError::InvalidRecord)?;
                    let prefix = if page == crate::pages::FIRST_PAGE {
                        50
                    } else {
                        66
                    };
                    let entry = (stroke.id, prefix + stroke.points.len() * 16);
                    if board
                        .apply_page_stroke(page, stroke)
                        .map_err(JournalError::Document)?
                        == Outcome::Applied
                    {
                        operations.push(entry);
                    }
                } else if payload.len() == 257 {
                    let edit = decode_page(&payload).map_err(|_| JournalError::InvalidRecord)?;
                    let id = edit.id;
                    if board.apply_page(edit).map_err(JournalError::Document)? == Outcome::Applied {
                        operations.push((id, 275));
                    }
                } else if matches!(payload.len(), 57 | 77 | 82 | 114) {
                    let edit = decode_edit(&payload).map_err(|_| JournalError::InvalidRecord)?;
                    if board.apply_edit(edit).map_err(JournalError::Document)? == Outcome::Applied {
                        operations.push((edit.id, 132));
                    }
                } else {
                    let stroke = decode(&payload).map_err(|_| JournalError::InvalidRecord)?;
                    let entry = (stroke.id, 50 + stroke.points.len() * 16);
                    if board
                        .apply_page_stroke(crate::pages::FIRST_PAGE, stroke)
                        .map_err(JournalError::Document)?
                        == Outcome::Applied
                    {
                        operations.push(entry);
                    }
                }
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
            operations,
            replacements,
        })
    }

    pub fn board(&self) -> &Board {
        &self.board
    }

    /// In-memory index of the canonical journal, reconstructed on every open.
    /// No secondary persistent state or independently committed cursor.
    pub(crate) fn operations(&self) -> &[(u128, usize)] {
        &self.operations
    }

    pub fn commit(&mut self, stroke: Stroke) -> Result<Outcome, JournalError> {
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        if self
            .board
            .validate_page_stroke(crate::pages::FIRST_PAGE, &stroke)
            .map_err(JournalError::Document)?
            == Outcome::Duplicate
        {
            return Ok(Outcome::Duplicate);
        }
        self.append_record(&encode(&stroke))?;
        let entry = (stroke.id, 50 + stroke.points.len() * 16);
        let outcome = self
            .board
            .apply_stroke(stroke)
            .map_err(JournalError::Document)?;
        self.operations.push(entry);
        Ok(outcome)
    }
    pub fn commit_edit(&mut self, edit: Edit) -> Result<Outcome, JournalError> {
        if self
            .replacements
            .values()
            .any(|(_, hides)| hides.iter().any(|hide| hide.id == edit.id))
        {
            return Err(JournalError::InvalidRecord);
        }
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        if self
            .board
            .validate_edit(edit)
            .map_err(JournalError::Document)?
            == Outcome::Duplicate
        {
            return Ok(Outcome::Duplicate);
        }
        self.append_record(&encode_edit(edit).map_err(|_| JournalError::InvalidRecord)?)?;
        let outcome = self
            .board
            .apply_edit(edit)
            .map_err(JournalError::Document)?;
        self.operations.push((edit.id, 132));
        Ok(outcome)
    }
    pub fn commit_page_stroke(
        &mut self,
        page: u128,
        stroke: Stroke,
    ) -> Result<Outcome, JournalError> {
        if page == crate::pages::FIRST_PAGE {
            return self.commit(stroke);
        }
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        if self
            .board
            .validate_page_stroke(page, &stroke)
            .map_err(JournalError::Document)?
            == Outcome::Duplicate
        {
            return Ok(Outcome::Duplicate);
        }
        let mut payload = encode(&stroke);
        payload.extend_from_slice(&[8, 0, 0]);
        payload.extend_from_slice(&page.to_le_bytes());
        self.append_record(&payload)?;
        let entry = (stroke.id, 66 + stroke.points.len() * 16);
        let outcome = self
            .board
            .apply_page_stroke(page, stroke)
            .map_err(JournalError::Document)?;
        self.operations.push(entry);
        Ok(outcome)
    }

    pub fn commit_page(&mut self, edit: PageEdit) -> Result<Outcome, JournalError> {
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        if self
            .board
            .validate_page(&edit)
            .map_err(JournalError::Document)?
            == Outcome::Duplicate
        {
            return Ok(Outcome::Duplicate);
        }
        self.append_record(&encode_page(&edit).map_err(|_| JournalError::InvalidRecord)?)?;
        let id = edit.id;
        let outcome = self
            .board
            .apply_page(edit)
            .map_err(JournalError::Document)?;
        self.operations.push((id, 275));
        Ok(outcome)
    }

    pub fn commit_text(&mut self, edit: crate::text::TextEdit) -> Result<Outcome, JournalError> {
        if self
            .replacements
            .values()
            .any(|(texts, _)| texts.iter().any(|text| text.id == edit.id))
        {
            return Err(JournalError::InvalidRecord);
        }
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        if self
            .board
            .validate_text(&edit)
            .map_err(JournalError::Document)?
            == Outcome::Duplicate
        {
            return Ok(Outcome::Duplicate);
        }
        self.append_record(&crate::text::encode(&edit).map_err(|_| JournalError::InvalidRecord)?)?;
        let id = edit.id;
        let outcome = self
            .board
            .apply_text(edit)
            .map_err(JournalError::Document)?;
        self.operations.push((id, 18 + crate::text::RECORD_SIZE));
        Ok(outcome)
    }

    pub(crate) fn replacement(&self, id: u128) -> Option<&crate::protocol::Replacement> {
        self.replacements.get(&id)
    }

    pub(crate) fn operation_size(&self, id: u128) -> Option<usize> {
        self.operations
            .iter()
            .find(|entry| entry.0 == id)
            .map(|entry| entry.1)
    }

    pub fn commit_replacement(
        &mut self,
        texts: Vec<crate::text::TextEdit>,
        hides: Vec<Edit>,
    ) -> Result<Outcome, JournalError> {
        if self.poisoned {
            return Err(JournalError::Poisoned);
        }
        let payload = crate::protocol::encode_replacement(&texts, &hides)
            .map_err(|_| JournalError::InvalidRecord)?;
        let id = texts[0].id;
        if let Some((old_texts, old_hides)) = self.replacement(id) {
            return if old_texts == &texts && old_hides == &hides {
                Ok(Outcome::Duplicate)
            } else {
                Err(JournalError::InvalidRecord)
            };
        }
        if self
            .board
            .validate_ink_replacement(&texts, &hides)
            .map_err(JournalError::Document)?
            != Outcome::Applied
        {
            return Err(JournalError::InvalidRecord);
        }
        self.append_record(&payload)?;
        let outcome = self
            .board
            .apply_ink_replacement(&texts, &hides)
            .map_err(JournalError::Document)?;
        self.operations.push((id, 18 + payload.len()));
        self.replacements.insert(id, (texts, hides));
        Ok(outcome)
    }

    fn append_record(&mut self, payload: &[u8]) -> Result<(), JournalError> {
        let size = 8 + payload.len() as u64;
        if self.bytes + size > MAX_FILE {
            return Err(JournalError::Capacity);
        }
        let mut frame = Vec::with_capacity(size as usize);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&crc32(payload).to_le_bytes());
        frame.extend_from_slice(payload);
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
        Ok(())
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
