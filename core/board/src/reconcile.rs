//! Bounded replay of the immutable durable stroke set.
//! Reconnection starts a fresh replay; only remote durable ACK advances the cursor.
//! No separate operation database and no claim of CRDT support for future edits.
use crate::journal::JournaledBoard;
use crate::resource::Budget;
use crate::sync::{SyncError, SyncSession};
use std::collections::BTreeSet;

#[derive(Default)]
pub(crate) struct Replay {
    confirmed: BTreeSet<u128>,
}

impl Replay {
    pub(crate) fn confirm(&mut self, id: u128) {
        self.confirmed.insert(id);
    }

    pub(crate) fn contains(&self, id: u128) -> bool {
        self.confirmed.contains(&id)
    }

    pub(crate) fn count(&self) -> usize {
        self.confirmed.len()
    }

    pub(crate) fn next(
        &self,
        board: &JournaledBoard,
        sync: &mut SyncSession,
        budget: Budget,
    ) -> Result<Vec<Vec<u8>>, SyncError> {
        let mut packets = Vec::new();
        let mut bytes = 0;
        for stroke in board.board().strokes() {
            if self.confirmed.contains(&stroke.id) || sync.is_pending(stroke.id) {
                continue;
            }
            if packets.len() >= budget.replay_packets || sync.available() == 0 {
                break;
            }
            // Message prefix + stroke header + f64 coordinate pairs.
            let size = 50 + stroke.points.len() * 16;
            if bytes + size > budget.replay_bytes {
                break;
            }
            let packet = sync.send_stroke(board, stroke.id)?;
            bytes += packet.len();
            packets.push(packet);
        }
        Ok(packets)
    }
}
