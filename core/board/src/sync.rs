//! Transport-independent durable synchronization for an already authorized peer.
//! Network authentication, room binding and encryption must precede invocation.
use crate::journal::{JournalError, JournaledBoard};
use crate::protocol::{CodecError, Message};
use std::collections::BTreeSet;

const MAX_IN_FLIGHT: usize = 64;

#[derive(Debug)]
pub enum SyncError {
    InvalidRoom,
    WrongRoom,
    ReadOnly,
    UnexpectedAck,
    UnexpectedMessage,
    UnknownStroke,
    Backpressure,
    Codec(CodecError),
    Journal(JournalError),
}

pub struct SyncSession {
    room: u128,
    peer_can_write: bool,
    in_flight: BTreeSet<u128>,
}

impl SyncSession {
    /// This is a protocol state machine, not a credential or a pairing mechanism.
    pub fn new(room: u128, peer_can_write: bool) -> Result<Self, SyncError> {
        if room == 0 {
            return Err(SyncError::InvalidRoom);
        }
        Ok(Self {
            room,
            peer_can_write,
            in_flight: BTreeSet::new(),
        })
    }

    pub fn send_stroke(&mut self, board: &JournaledBoard, id: u128) -> Result<Vec<u8>, SyncError> {
        if self.in_flight.len() >= MAX_IN_FLIGHT && !self.in_flight.contains(&id) {
            return Err(SyncError::Backpressure);
        }
        if board.operation_size(id).is_none() {
            return Err(SyncError::UnknownStroke);
        }
        let message = if let Some((texts, hides)) = board.replacement(id) {
            Message::InkReplacement {
                room: self.room,
                texts: texts.clone(),
                hides: hides.clone(),
            }
        } else if let Some(edit) = board.board().text_operation(id) {
            Message::Text {
                room: self.room,
                edit: edit.clone(),
            }
        } else if let Some(edit) = board.board().pages().operation(id) {
            Message::Page {
                room: self.room,
                edit: edit.clone(),
            }
        } else if let Some(edit) = board.board().edit(id) {
            Message::Edit {
                room: self.room,
                edit: *edit,
            }
        } else if board.board().stroke_page(id) != crate::pages::FIRST_PAGE {
            Message::PageStroke {
                room: self.room,
                page: board.board().stroke_page(id),
                stroke: board
                    .board()
                    .stroke(id)
                    .ok_or(SyncError::UnknownStroke)?
                    .clone(),
            }
        } else {
            Message::Stroke {
                room: self.room,
                stroke: board
                    .board()
                    .stroke(id)
                    .ok_or(SyncError::UnknownStroke)?
                    .clone(),
            }
        };
        let bytes = message.encode().map_err(SyncError::Codec)?;
        self.in_flight.insert(id);
        Ok(bytes)
    }

    pub(crate) fn is_pending(&self, id: u128) -> bool {
        self.in_flight.contains(&id)
    }

    pub(crate) fn available(&self) -> usize {
        MAX_IN_FLIGHT - self.in_flight.len()
    }

    pub fn pending(&self) -> impl Iterator<Item = u128> + '_ {
        self.in_flight.iter().copied()
    }

    pub fn receive(
        &mut self,
        board: &mut JournaledBoard,
        bytes: &[u8],
    ) -> Result<Option<Vec<u8>>, SyncError> {
        self.receive_message(board, Message::decode(bytes).map_err(SyncError::Codec)?)
    }

    pub(crate) fn receive_message(
        &mut self,
        board: &mut JournaledBoard,
        message: Message,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        match message {
            Message::InkReplacement { room, texts, hides } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.peer_can_write {
                    return Err(SyncError::ReadOnly);
                }
                let stroke_id = texts.first().ok_or(SyncError::UnexpectedMessage)?.id;
                board
                    .commit_replacement(texts, hides)
                    .map_err(SyncError::Journal)?;
                Ok(Some(
                    Message::DurableAck { room, stroke_id }
                        .encode()
                        .map_err(SyncError::Codec)?,
                ))
            }
            Message::Text { room, edit } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.peer_can_write {
                    return Err(SyncError::ReadOnly);
                }
                let stroke_id = edit.id;
                board.commit_text(edit).map_err(SyncError::Journal)?;
                Ok(Some(
                    Message::DurableAck { room, stroke_id }
                        .encode()
                        .map_err(SyncError::Codec)?,
                ))
            }
            Message::PageStroke { room, page, stroke } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.peer_can_write {
                    return Err(SyncError::ReadOnly);
                }
                let stroke_id = stroke.id;
                board
                    .commit_page_stroke(page, stroke)
                    .map_err(SyncError::Journal)?;
                Ok(Some(
                    Message::DurableAck { room, stroke_id }
                        .encode()
                        .map_err(SyncError::Codec)?,
                ))
            }
            Message::Page { room, edit } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.peer_can_write {
                    return Err(SyncError::ReadOnly);
                }
                let stroke_id = edit.id;
                board.commit_page(edit).map_err(SyncError::Journal)?;
                Ok(Some(
                    Message::DurableAck { room, stroke_id }
                        .encode()
                        .map_err(SyncError::Codec)?,
                ))
            }
            Message::Edit { room, edit } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.peer_can_write {
                    return Err(SyncError::ReadOnly);
                }
                board.commit_edit(edit).map_err(SyncError::Journal)?;
                Ok(Some(
                    Message::DurableAck {
                        room,
                        stroke_id: edit.id,
                    }
                    .encode()
                    .map_err(SyncError::Codec)?,
                ))
            }
            Message::Stroke { room, stroke } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.peer_can_write {
                    return Err(SyncError::ReadOnly);
                }
                let stroke_id = stroke.id;
                board.commit(stroke).map_err(SyncError::Journal)?;
                let ack = Message::DurableAck { room, stroke_id };
                Ok(Some(ack.encode().map_err(SyncError::Codec)?))
            }
            Message::DurableAck { room, stroke_id } => {
                if room != self.room {
                    return Err(SyncError::WrongRoom);
                }
                if !self.in_flight.remove(&stroke_id) {
                    return Err(SyncError::UnexpectedAck);
                }
                Ok(None)
            }
            _ => Err(SyncError::UnexpectedMessage),
        }
    }
}
