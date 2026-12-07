//! Bounded replay of the immutable durable stroke set.
//! Reconnection starts a fresh replay. Sent entries remain pending until durable ACK.
//! No separate operation database and no claim of CRDT support for future edits.
use crate::journal::JournaledBoard;
use crate::resource::Budget;
use crate::sync::{SyncError, SyncSession};
use std::collections::BTreeSet;

#[derive(Default)]
pub(crate) struct Replay {
    confirmed: BTreeSet<u128>,
    cursor: usize,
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
        &mut self,
        board: &JournaledBoard,
        sync: &mut SyncSession,
        budget: Budget,
    ) -> Result<Vec<Vec<u8>>, SyncError> {
        let mut packets = Vec::new();
        let mut bytes = 0;
        while let Some(&(id, size)) = board.operations().get(self.cursor) {
            if self.confirmed.contains(&id) || sync.is_pending(id) {
                self.cursor += 1;
                continue;
            }
            if packets.len() >= budget.replay_packets || sync.available() == 0 {
                break;
            }
            // Message prefix + stroke header + f64 coordinate pairs.

            if bytes + size > budget.replay_bytes {
                break;
            }
            let packet = sync.send_stroke(board, id)?;
            bytes += packet.len();
            packets.push(packet);
            self.cursor += 1;
        }
        Ok(packets)
    }
}
