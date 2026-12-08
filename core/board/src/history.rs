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
    /// Stage a compensation for an explicit local history entry. The local
    /// cursor supplies the desired values; only the board can authorize the
    /// exact field versions. Legacy stroke creation uses source zero.
    pub fn guard_history_edit(&self, source: u128, mut next: Edit) -> Result<Edit, HistoryError> {
        if !self.on_active_page(next.target) || self.stroke(next.target).is_none() {
            return Err(HistoryError::Unknown);
        }
        let owned = self.owned_fields(next.target, source, next.mask, next.segment);
        if owned == 0 || owned != next.mask {
            return Err(HistoryError::Superseded);
        }
        // Old browser histories have no author or parent. Preserve their
        // persisted cursor semantics instead of fabricating an author.
        if let Some(original) = self.edit(source) {
            if next.author != 0 && original.author == next.author {
                next.parent = source;
            }
        }
        self.validate_edit(next)
            .map_err(|_| HistoryError::Invalid)?;
        Ok(next)
    }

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
            .max_edit_clock()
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
