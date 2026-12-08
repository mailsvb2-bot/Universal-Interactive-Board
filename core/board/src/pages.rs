//! Replicated page metadata. Stable IDs and last-writer ordering survive replay.
//! A deleted page is a tombstone; its ink is not destroyed.
use std::collections::BTreeMap;

pub const MAX_PAGE_OPERATIONS: usize = 4096;
pub const MAX_PAGE_NAME: usize = 96;
pub const FIRST_PAGE: u128 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageEdit {
    pub id: u128,
    pub page: u128,
    pub clock: u64,
    pub visible: bool,
    pub order: i32,
    pub name: String,
}

impl PageEdit {
    pub fn valid(&self) -> bool {
        self.id != 0
            && self.page != 0
            && self.clock != 0
            && (self.page != FIRST_PAGE || self.visible)
            && !self.name.trim().is_empty()
            && self.name.len() <= MAX_PAGE_NAME
            && !self.name.chars().any(char::is_control)
    }
}

#[derive(Default)]
pub struct Pages {
    operations: BTreeMap<u128, PageEdit>,
    winners: BTreeMap<u128, u128>,
    clock: u64,
}

impl Pages {
    pub fn validate(&self, edit: &PageEdit) -> Result<crate::Outcome, crate::ApplyError> {
        use crate::{ApplyError, Outcome};
        if !edit.valid() {
            return Err(ApplyError::InvalidStroke);
        }
        if let Some(old) = self.operations.get(&edit.id) {
            return if old == edit {
                Ok(Outcome::Duplicate)
            } else {
                Err(ApplyError::ConflictingId)
            };
        }
        if self.operations.len() >= MAX_PAGE_OPERATIONS {
            return Err(ApplyError::Capacity);
        }
        Ok(Outcome::Applied)
    }

    pub fn apply(&mut self, edit: PageEdit) -> Result<crate::Outcome, crate::ApplyError> {
        let outcome = self.validate(&edit)?;
        if outcome == crate::Outcome::Duplicate {
            return Ok(outcome);
        }
        self.clock = self.clock.max(edit.clock);
        let replace = self
            .winners
            .get(&edit.page)
            .and_then(|id| self.operations.get(id))
            .is_none_or(|old| (old.clock, old.id) < (edit.clock, edit.id));
        if replace {
            self.winners.insert(edit.page, edit.id);
        }
        self.operations.insert(edit.id, edit);
        Ok(outcome)
    }

    pub fn operation(&self, id: u128) -> Option<&PageEdit> {
        self.operations.get(&id)
    }

    pub fn clock(&self) -> u64 {
        self.clock
    }

    pub fn visible(&self) -> Vec<PageEdit> {
        let mut pages: Vec<_> = self
            .winners
            .values()
            .filter_map(|id| self.operations.get(id))
            .filter(|page| page.visible)
            .cloned()
            .collect();
        if !self.winners.contains_key(&FIRST_PAGE) {
            pages.push(PageEdit {
                id: 0,
                page: FIRST_PAGE,
                clock: 0,
                visible: true,
                order: 0,
                name: "Page 1".into(),
            });
        }
        pages.sort_by_key(|page| (page.order, page.page));
        pages
    }
}
