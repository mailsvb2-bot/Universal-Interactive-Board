//! History is a derived view of the canonical operation log.
//! Undo/redo is a new compensating operation, never removal of a journal record.
use crate::{
    edit::{Edit, FIELDS, SEGMENT},
    Board,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HistoryError {
    Unknown,
    Foreign,
    Superseded,
    Invalid,
}

impl Board {
    /// Recover the previous value for each field from immutable operations,
    /// not from a browser-side snapshot. Only the current writer may compensate.
    pub fn compensation(
        &self,
        author: u128,
        source: u128,
        new_id: u128,
    ) -> Result<Edit, HistoryError> {
        let original = *self.edit(source).ok_or(HistoryError::Unknown)?;
        if author == 0 || original.author != author {
            return Err(HistoryError::Foreign);
        }
        if !self.is_current_edit(original) {
            return Err(HistoryError::Superseded);
        }
        let mut next = original;
        next.id = new_id;
        next.clock = self
            .edits()
            .map(|e| e.clock)
            .max()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or(HistoryError::Invalid)?;
        next.parent = source;
        if original.mask == SEGMENT {
            next.visible = self
                .edits()
                .filter(|e| {
                    e.target == original.target
                        && e.mask == SEGMENT
                        && e.segment == original.segment
                        && e.order() < original.order()
                })
                .max_by_key(|e| e.order())
                .is_none_or(|e| e.visible);
        } else {
            for field in FIELDS {
                if original.mask & field == 0 {
                    continue;
                }
                let previous = self
                    .edits()
                    .filter(|e| {
                        e.target == original.target
                            && e.mask != SEGMENT
                            && e.mask & field != 0
                            && e.order() < original.order()
                    })
                    .max_by_key(|e| e.order())
                    .copied()
                    .unwrap_or_else(|| Edit::identity(original.target));
                next.merge_field(previous, field);
            }
        }
        self.validate_edit(next)
            .map_err(|_| HistoryError::Invalid)?;
        Ok(next)
    }

    /// The latest locally authored root action that is currently effective.
    /// A compensation chain alternates undo and redo; only the tip is eligible.
    pub fn history_tip(&self, author: u128, redo: bool) -> Option<u128> {
        if author == 0 {
            return None;
        }
        let parents: std::collections::BTreeSet<_> = self
            .edits()
            .filter(|e| e.author == author && e.parent != 0)
            .map(|e| e.parent)
            .collect();
        self.edits()
            .filter(|e| e.author == author && !parents.contains(&e.id) && self.is_current_edit(**e))
            .filter(|e| {
                let mut cursor = **e;
                let mut parity = false;
                while cursor.parent != 0 {
                    let Some(parent) = self.edit(cursor.parent) else {
                        return false;
                    };
                    if parent.author != author || parent.order() >= cursor.order() {
                        return false;
                    }
                    parity = !parity;
                    cursor = *parent;
                }
                parity == redo
            })
            .max_by_key(|e| e.order())
            .map(|e| e.id)
    }
}
