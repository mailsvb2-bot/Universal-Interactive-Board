//! Room runtime owns the durable journal, grants, peer sync and ephemeral previews.
use crate::coordinates::Viewport;
use crate::ink::InkProfile;
use crate::input::{InputEngine, InputError, Sample};
use crate::journal::JournaledBoard;
use crate::preview::{PreviewError, Previews};
use crate::protocol::Message;
use crate::session::{Grant, Role, Session, SessionError};
use crate::sync::{SyncError, SyncSession};
use crate::Outcome;
use crate::{Board, Point, Stroke};
use std::collections::BTreeMap;

#[derive(Debug)]
pub enum RuntimeError {
    Session(SessionError),
    Sync(SyncError),
    Preview(PreviewError),
    Input(InputError),
}

pub struct RoomRuntime {
    session: Session,
    journal: JournaledBoard,
    previews: Previews,
    peers: BTreeMap<u128, SyncSession>,
    input: InputEngine,
}

impl RoomRuntime {
    pub fn new(room: u128, journal: JournaledBoard) -> Result<Self, RuntimeError> {
        Ok(Self {
            session: Session::new(room).map_err(RuntimeError::Session)?,
            journal,
            previews: Previews::default(),
            peers: BTreeMap::new(),
            input: InputEngine::default(),
        })
    }

    pub fn approve(
        &mut self,
        peer: u128,
        role: Role,
        now: u64,
        lease: u64,
    ) -> Result<Grant, RuntimeError> {
        self.tick(now)?;
        let grant = self
            .session
            .approve(peer, role, now, lease)
            .map_err(RuntimeError::Session)?;
        self.previews.disconnect(peer);
        self.peers.insert(
            peer,
            SyncSession::new(self.session.room(), role == Role::Editor)
                .map_err(RuntimeError::Sync)?,
        );
        Ok(grant)
    }

    pub fn revoke(&mut self, peer: u128) {
        self.session.revoke(peer);
        self.peers.remove(&peer);
        self.previews.disconnect(peer);
    }

    pub fn close(&mut self) {
        self.session.close();
        self.peers.clear();
        self.previews = Previews::default();
        self.input = InputEngine::default();
    }

    pub fn tick(&mut self, now: u64) -> Result<(), RuntimeError> {
        self.session.tick(now).map_err(RuntimeError::Session)?;
        self.peers.retain(|peer, _| {
            let active = self.session.contains(*peer);
            if !active {
                self.previews.disconnect(*peer);
            }
            active
        });
        Ok(())
    }

    fn authorize(&mut self, grant: Grant, write: bool, now: u64) -> Result<(), RuntimeError> {
        self.tick(now)?;
        self.session
            .authorize(grant, write, now)
            .map_err(RuntimeError::Session)
    }

    pub fn receive(
        &mut self,
        grant: Grant,
        bytes: &[u8],
        now: u64,
    ) -> Result<Option<Vec<u8>>, RuntimeError> {
        self.authorize(grant, false, now)?;
        let message =
            Message::decode(bytes).map_err(|e| RuntimeError::Sync(SyncError::Codec(e)))?;
        let room = match &message {
            Message::Stroke { room, .. }
            | Message::DurableAck { room, .. }
            | Message::Begin { room, .. }
            | Message::Update { room, .. }
            | Message::Cancel { room, .. } => *room,
        };
        if room != self.session.room() {
            return Err(RuntimeError::Sync(SyncError::WrongRoom));
        }
        let completed = match &message {
            Message::Stroke { stroke, .. } => {
                self.authorize(grant, true, now)?;
                Some(stroke.id)
            }
            Message::DurableAck { .. } => None,
            Message::Begin { stroke, .. } => {
                self.begin_preview(grant, stroke.clone(), now)?;
                return Ok(None);
            }
            Message::Update {
                stroke_id,
                sequence,
                points,
                ..
            } => {
                self.update_preview(grant, *stroke_id, *sequence, points, now)?;
                return Ok(None);
            }
            Message::Cancel { stroke_id, .. } => {
                self.cancel_preview(grant, *stroke_id, now)?;
                return Ok(None);
            }
        };
        let peer = self
            .peers
            .get_mut(&grant.peer)
            .ok_or(RuntimeError::Session(SessionError::Revoked))?;
        let response = peer
            .receive_message(&mut self.journal, message)
            .map_err(RuntimeError::Sync)?;
        if let Some(id) = completed {
            self.previews.finish_id(id);
        }
        Ok(response)
    }

    pub fn local_begin(
        &mut self,
        sample: Sample,
        viewport: Viewport,
        id: u128,
        style: ([u8; 4], f64),
        now: u64,
    ) -> Result<(), RuntimeError> {
        self.tick(now)?;
        self.input
            .begin(sample, viewport, id, style.0, style.1)
            .map_err(RuntimeError::Input)
    }

    pub fn local_append(&mut self, sample: Sample, now: u64) -> Result<(), RuntimeError> {
        self.tick(now)?;
        self.input.append(sample).map_err(RuntimeError::Input)
    }

    pub fn local_finish(
        &mut self,
        pointer: u64,
        profile: InkProfile,
        now: u64,
    ) -> Result<Outcome, RuntimeError> {
        self.tick(now)?;
        self.input
            .finish(pointer, profile, &mut self.journal)
            .map_err(RuntimeError::Input)
    }

    pub fn local_cancel(&mut self, pointer: u64) -> Result<Stroke, RuntimeError> {
        self.input.cancel(pointer).map_err(RuntimeError::Input)
    }

    pub fn local_preview(&self) -> Option<&Stroke> {
        self.input.preview()
    }

    pub fn send(&mut self, grant: Grant, id: u128, now: u64) -> Result<Vec<u8>, RuntimeError> {
        self.authorize(grant, false, now)?;
        self.peers
            .get_mut(&grant.peer)
            .ok_or(RuntimeError::Session(SessionError::Revoked))?
            .send_stroke(&self.journal, id)
            .map_err(RuntimeError::Sync)
    }

    pub fn begin_preview(
        &mut self,
        grant: Grant,
        stroke: Stroke,
        now: u64,
    ) -> Result<(), RuntimeError> {
        self.authorize(grant, true, now)?;
        if self.journal.board().stroke(stroke.id).is_some() {
            return Err(RuntimeError::Preview(PreviewError::Conflict));
        }
        self.previews
            .begin(grant.peer, stroke)
            .map_err(RuntimeError::Preview)
    }

    pub fn update_preview(
        &mut self,
        grant: Grant,
        id: u128,
        sequence: u32,
        points: &[Point],
        now: u64,
    ) -> Result<(), RuntimeError> {
        self.authorize(grant, true, now)?;
        self.previews
            .update(grant.peer, id, sequence, points)
            .map_err(RuntimeError::Preview)
    }

    pub fn cancel_preview(&mut self, grant: Grant, id: u128, now: u64) -> Result<(), RuntimeError> {
        self.authorize(grant, true, now)?;
        self.previews.finish(grant.peer, id);
        Ok(())
    }

    pub fn board(&self) -> &Board {
        self.journal.board()
    }

    pub fn previews(&self) -> impl Iterator<Item = &Stroke> {
        self.previews.strokes()
    }
}
