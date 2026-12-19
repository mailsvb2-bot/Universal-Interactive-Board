//! Room runtime owns the durable journal, grants, peer sync and ephemeral previews.
use crate::coordinates::Viewport;
use crate::ink::InkProfile;
use crate::input::{InputEngine, InputError, Sample};
use crate::journal::JournaledBoard;
use crate::preview::{PreviewError, Previews};
use crate::protocol::Message;
use crate::reconcile::Replay;
use crate::resource::{Budget, Governor, Profile, Thermal};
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

struct Peer {
    sync: SyncSession,
    replay: Replay,
}

impl Peer {
    fn replay_has(&self, id: u128) -> bool {
        self.replay.contains(id)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Diagnostics {
    pub durable_strokes: usize,
    pub preview_points: usize,
    pub active_peers: usize,
    pub pending_packets: usize,
    pub budget: Budget,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PeerProgress {
    pub confirmed: usize,
    pub pending: usize,
    pub known_strokes: usize,
}

pub struct RoomRuntime {
    session: Session,
    journal: JournaledBoard,
    previews: Previews,
    peers: BTreeMap<u128, Peer>,
    governor: Governor,
    input: InputEngine,
}

impl RoomRuntime {
    pub fn new(room: u128, journal: JournaledBoard) -> Result<Self, RuntimeError> {
        Ok(Self {
            session: Session::new(room).map_err(RuntimeError::Session)?,
            journal,
            previews: Previews::default(),
            peers: BTreeMap::new(),
            governor: Governor::default(),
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
            Peer {
                sync: SyncSession::new(self.session.room(), role == Role::Editor)
                    .map_err(RuntimeError::Sync)?,
                replay: Replay::default(),
            },
        );
        Ok(grant)
    }

    pub fn preview_ids_for(&self, peer: u128) -> Vec<u128> {
        self.previews.ids_for(peer)
    }

    pub fn revoke(&mut self, peer: u128) {
        self.session.revoke(peer);
        self.peers.remove(&peer);
        self.previews.disconnect(peer);
    }

    /// Revoke only the grant associated with the disconnected transport.
    pub fn disconnect(&mut self, grant: Grant, now: u64) {
        if self.authorize(grant, false, now).is_ok() {
            self.revoke(grant.peer);
        }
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

    pub fn check_grant(&mut self, grant: Grant, now: u64) -> Result<(), RuntimeError> {
        self.authorize(grant, false, now)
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
            Message::InkReplacement { room, .. }
            | Message::Text { room, .. }
            | Message::PageBegin { room, .. }
            | Message::PageStroke { room, .. }
            | Message::Page { room, .. }
            | Message::Edit { room, .. }
            | Message::Stroke { room, .. }
            | Message::DurableAck { room, .. }
            | Message::Begin { room, .. }
            | Message::Update { room, .. }
            | Message::Cancel { room, .. } => *room,
        };
        if room != self.session.room() {
            return Err(RuntimeError::Sync(SyncError::WrongRoom));
        }
        let committed_id = match &message {
            Message::InkReplacement { texts, .. } => texts.first().map(|text| text.id),
            Message::Text { edit, .. } => Some(edit.id),
            Message::Page { edit, .. } => Some(edit.id),
            Message::Edit { edit, .. } => Some(edit.id),
            Message::Stroke { stroke, .. } | Message::PageStroke { stroke, .. } => Some(stroke.id),
            _ => None,
        };
        let completed = match &message {
            Message::InkReplacement { .. }
            | Message::Text { .. }
            | Message::Page { .. }
            | Message::Edit { .. } => {
                self.authorize(grant, true, now)?;
                None
            }
            Message::Stroke { stroke, .. } | Message::PageStroke { stroke, .. } => {
                self.authorize(grant, true, now)?;
                Some(stroke.id)
            }
            Message::DurableAck { .. } => None,
            Message::PageBegin { page, stroke, .. } => {
                self.begin_page_preview(grant, *page, stroke.clone(), now)?;
                return Ok(None);
            }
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
        let ack_id = match &message {
            Message::DurableAck { stroke_id, .. } => Some(*stroke_id),
            _ => None,
        };
        // A duplicate ACK is harmless only if previously confirmed in this grant.
        if let Some(id) = ack_id {
            if peer.replay_has(id) && !peer.sync.is_pending(id) {
                return Ok(None);
            }
        }
        let response = peer
            .sync
            .receive_message(&mut self.journal, message)
            .map_err(RuntimeError::Sync)?;
        if let Some(id) = ack_id {
            peer.replay.confirm(id);
        }
        // A successful incoming durable commit proves this peer already has
        // the operation. Do not send its entire drawing straight back to it.
        if let Some(id) = committed_id {
            peer.replay.confirm(id);
        }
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
            .sync
            .send_stroke(&self.journal, id)
            .map_err(RuntimeError::Sync)
    }

    pub fn begin_preview(
        &mut self,
        grant: Grant,
        stroke: Stroke,
        now: u64,
    ) -> Result<(), RuntimeError> {
        self.begin_page_preview(grant, crate::pages::FIRST_PAGE, stroke, now)
    }

    pub fn begin_page_preview(
        &mut self,
        grant: Grant,
        page: u128,
        stroke: Stroke,
        now: u64,
    ) -> Result<(), RuntimeError> {
        self.authorize(grant, true, now)?;
        if self.journal.board().stroke(stroke.id).is_some() {
            return Err(RuntimeError::Preview(PreviewError::Conflict));
        }
        if self.previews.points() >= self.governor.budget().preview_points {
            return Err(RuntimeError::Preview(PreviewError::Capacity));
        }
        self.previews
            .begin_page(grant.peer, page, stroke)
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
        if self.previews.points().saturating_add(points.len())
            > self.governor.budget().preview_points
        {
            return Err(RuntimeError::Preview(PreviewError::Capacity));
        }
        self.previews
            .update(grant.peer, id, sequence, points)
            .map_err(RuntimeError::Preview)
    }

    pub fn cancel_preview(&mut self, grant: Grant, id: u128, now: u64) -> Result<(), RuntimeError> {
        self.authorize(grant, true, now)?;
        self.previews.finish(grant.peer, id);
        Ok(())
    }

    pub fn configure_resources(&mut self, profile: Profile, thermal: Thermal) {
        self.governor.configure(profile, thermal);
        if self.previews.points() > self.governor.budget().preview_points {
            self.previews = Previews::default();
        }
    }

    pub fn replay_next(&mut self, grant: Grant, now: u64) -> Result<Vec<Vec<u8>>, RuntimeError> {
        self.authorize(grant, false, now)?;
        let peer = self
            .peers
            .get_mut(&grant.peer)
            .ok_or(RuntimeError::Session(SessionError::Revoked))?;
        peer.replay
            .next(&self.journal, &mut peer.sync, self.governor.budget())
            .map_err(RuntimeError::Sync)
    }

    /// A failed transport must not silently forget the durable operation.
    pub fn retry_pending(&mut self, grant: Grant, now: u64) -> Result<Vec<Vec<u8>>, RuntimeError> {
        self.authorize(grant, false, now)?;
        let peer = self
            .peers
            .get_mut(&grant.peer)
            .ok_or(RuntimeError::Session(SessionError::Revoked))?;
        let budget = self.governor.budget();
        let ids: Vec<_> = peer.sync.pending().take(budget.replay_packets).collect();
        let mut bytes = 0;
        let mut packets = Vec::new();
        for id in ids {
            let size = if self.journal.replacement(id).is_some() {
                self.journal
                    .operation_size(id)
                    .ok_or(RuntimeError::Sync(SyncError::UnknownStroke))?
            } else if self.journal.board().text_operation(id).is_some() {
                18 + crate::text::RECORD_SIZE
            } else if self.journal.board().pages().operation(id).is_some() {
                275
            } else if self.journal.board().edit(id).is_some() {
                132
            } else {
                66 + self
                    .journal
                    .board()
                    .stroke(id)
                    .ok_or(RuntimeError::Sync(SyncError::UnknownStroke))?
                    .points
                    .len()
                    * 16
            };
            if bytes + size > budget.replay_bytes {
                break;
            }
            let packet = peer
                .sync
                .send_stroke(&self.journal, id)
                .map_err(RuntimeError::Sync)?;
            bytes += packet.len();
            packets.push(packet);
        }
        Ok(packets)
    }

    /// Readiness is derived from the durable journal, not socket presence.
    pub fn peer_caught_up(&mut self, grant: Grant, now: u64) -> Result<bool, RuntimeError> {
        self.authorize(grant, false, now)?;
        let peer = self
            .peers
            .get(&grant.peer)
            .ok_or(RuntimeError::Session(SessionError::Revoked))?;
        // Confirmations are admitted only for committed journal operations.
        // Equal cardinality therefore proves coverage without scanning history.
        Ok(peer.sync.pending().next().is_none()
            && peer.replay.count() == self.journal.operations().len())
    }

    pub fn peer_progress(&mut self, grant: Grant, now: u64) -> Result<PeerProgress, RuntimeError> {
        self.authorize(grant, false, now)?;
        let peer = self
            .peers
            .get(&grant.peer)
            .ok_or(RuntimeError::Session(SessionError::Revoked))?;
        Ok(PeerProgress {
            confirmed: peer.replay.count(),
            pending: peer.sync.pending().count(),
            known_strokes: self.journal.board().base_strokes().count(),
        })
    }

    pub fn diagnostics(&self) -> Diagnostics {
        Diagnostics {
            durable_strokes: self.journal.board().base_strokes().count(),
            preview_points: self.previews.points(),
            active_peers: self.session.active_peers(),
            pending_packets: self
                .peers
                .values()
                .map(|peer| peer.sync.pending().count())
                .sum(),
            budget: self.governor.budget(),
        }
    }

    pub fn board(&self) -> &Board {
        self.journal.board()
    }

    pub fn previews(&self) -> impl Iterator<Item = &Stroke> {
        self.previews.strokes()
    }
}
