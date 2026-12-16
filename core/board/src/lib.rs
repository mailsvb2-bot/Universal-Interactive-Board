//! Pure document operations. No network, UI or platform effects.
use std::collections::BTreeMap;

pub mod coordinates;
pub mod edit;
pub mod eraser;
pub mod handwriting;
pub mod history;
pub mod ink;
pub mod input;
pub mod input_profile;
#[cfg(not(target_arch = "wasm32"))]
pub mod journal;
pub mod pages;
pub mod preview;
pub mod protocol;
pub mod recognition;
#[cfg(not(target_arch = "wasm32"))]
mod reconcile;
pub mod resource;
#[cfg(not(target_arch = "wasm32"))]
pub mod runtime;
#[cfg(not(target_arch = "wasm32"))]
pub mod session;
#[cfg(not(target_arch = "wasm32"))]
pub mod sync;
pub mod text;
#[cfg(not(target_arch = "wasm32"))]
pub mod transport;

pub const MAX_POINTS: usize = 16_384;
pub const MAX_STROKES: usize = 10_000;
pub const MAX_TOTAL_POINTS: usize = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Stroke {
    pub id: u128,
    pub points: Vec<Point>,
    pub rgba: [u8; 4],
    pub width: f64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ApplyError {
    InvalidStroke,
    ConflictingId,
    Capacity,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Applied,
    Duplicate,
}

#[derive(Default)]
pub struct Board {
    pages: pages::Pages,
    text_operations: BTreeMap<u128, text::TextEdit>,
    text_winners: BTreeMap<u128, u128>,
    replacement_members: BTreeMap<u128, u128>,
    replacement_ids: BTreeMap<u128, Vec<u128>>,
    stroke_pages: BTreeMap<u128, u128>,
    active_page: Option<u128>,
    strokes: BTreeMap<u128, Stroke>,
    total_points: usize,
    max_clock: u64,
    geometry: BTreeMap<u128, Stroke>,
    bounds: BTreeMap<u128, (Point, Point)>,
    edits: BTreeMap<u128, edit::Edit>,
    winners: BTreeMap<u128, edit::Edit>,
    field_versions: BTreeMap<u128, [(u64, u128); 5]>,
    segment_versions: BTreeMap<(u128, u32), edit::Edit>,
    projected: BTreeMap<(i32, u128, u32), Stroke>,
}

impl Board {
    pub fn text_operation(&self, id: u128) -> Option<&text::TextEdit> {
        self.text_operations.get(&id)
    }

    pub fn text_winner(&self, object: u128) -> Option<&text::TextEdit> {
        self.text_winners
            .get(&object)
            .and_then(|id| self.text_operations.get(id))
    }

    pub fn visible_text(&self) -> impl Iterator<Item = &text::TextEdit> {
        self.text_winners
            .values()
            .filter_map(|id| self.text_operations.get(id))
            .filter(|edit| edit.visible && self.active_page.is_none_or(|page| page == edit.page))
    }

    pub fn remaining_text_capacity(&self) -> usize {
        text::MAX_TEXT_OPERATIONS.saturating_sub(self.text_operations.len())
    }

    pub fn validate_text(&self, edit: &text::TextEdit) -> Result<Outcome, ApplyError> {
        if !edit.valid() {
            return Err(ApplyError::InvalidStroke);
        }
        if self.replacement_members.contains_key(&edit.id) {
            return Err(ApplyError::ConflictingId);
        }
        if self.strokes.contains_key(&edit.id)
            || self.edits.contains_key(&edit.id)
            || self.pages.operation(edit.id).is_some()
        {
            return Err(ApplyError::ConflictingId);
        }
        if let Some(old) = self.text_operations.get(&edit.id) {
            return if old == edit {
                Ok(Outcome::Duplicate)
            } else {
                Err(ApplyError::ConflictingId)
            };
        }
        if self.remaining_text_capacity() == 0 {
            return Err(ApplyError::Capacity);
        }
        Ok(Outcome::Applied)
    }

    pub fn apply_text(&mut self, edit: text::TextEdit) -> Result<Outcome, ApplyError> {
        let outcome = self.validate_text(&edit)?;
        if outcome == Outcome::Applied {
            let replace = self
                .text_winners
                .get(&edit.object)
                .and_then(|id| self.text_operations.get(id))
                .is_none_or(|old| (old.clock, old.id) < (edit.clock, edit.id));
            if replace {
                self.text_winners.insert(edit.object, edit.id);
            }
            self.max_clock = self.max_clock.max(edit.clock);
            self.text_operations.insert(edit.id, edit);
        }
        Ok(outcome)
    }

    /// Validate the complete ink replacement before modifying either register.
    /// This is a document primitive; persistence and transport must preserve
    /// the same transaction boundary.
    pub fn validate_ink_replacement(
        &self,
        texts: &[text::TextEdit],
        hides: &[edit::Edit],
    ) -> Result<Outcome, ApplyError> {
        if texts.is_empty() || hides.is_empty() || texts.len() > 128 || hides.len() > 512 {
            return Err(ApplyError::InvalidStroke);
        }
        let transaction = texts[0].id;
        let members: Vec<_> = texts
            .iter()
            .map(|text| text.id)
            .chain(hides.iter().map(|hide| hide.id))
            .collect();
        let retry = self.replacement_ids.get(&transaction);
        if retry.is_some_and(|old| old != &members) {
            return Err(ApplyError::ConflictingId);
        }
        let page = texts[0].page;
        let mut ids = std::collections::BTreeSet::new();
        let mut objects = std::collections::BTreeSet::new();
        let mut targets = std::collections::BTreeSet::new();
        let mut fresh_texts = 0;
        let mut fresh_hides = 0;
        for text in texts {
            if text.visible != texts[0].visible
                || text.page != page
                || !objects.insert(text.object)
            {
                return Err(ApplyError::InvalidStroke);
            }
            if !ids.insert(text.id) {
                return Err(ApplyError::ConflictingId);
            }
            if retry.is_some() {
                if self.text_operation(text.id) != Some(text) {
                    return Err(ApplyError::ConflictingId);
                }
            } else if self.validate_text(text)? == Outcome::Applied {
                fresh_texts += 1;
            }
        }
        for &hide in hides {
            if hide.mask != edit::VISIBILITY
                || hide.visible == texts[0].visible
                || !targets.insert(hide.target)
            {
                return Err(ApplyError::InvalidStroke);
            }
            if !ids.insert(hide.id) {
                return Err(ApplyError::ConflictingId);
            }
            if self.stroke(hide.target).is_none() || self.stroke_page(hide.target) != page {
                return Err(ApplyError::InvalidStroke);
            }
            if retry.is_some() {
                if self.edit(hide.id) != Some(&hide) {
                    return Err(ApplyError::ConflictingId);
                }
            } else if self.validate_edit(hide)? == Outcome::Applied {
                fresh_hides += 1;
            }
        }
        if retry.is_some() {
            return Ok(Outcome::Duplicate);
        }
        // A partial duplicate is not an atomic retry.
        if fresh_texts != texts.len() || fresh_hides != hides.len() {
            return Err(ApplyError::ConflictingId);
        }
        if fresh_texts > self.remaining_text_capacity() || self.edits.len() + fresh_hides > 100_000
        {
            return Err(ApplyError::Capacity);
        }
        // A reversal must own every member of one previous envelope. A
        // new recognition has no preceding text winner and hides visible ink.
        let previous = self.text_winner(texts[0].object);
        let preceding = previous
            .and_then(|op| self.replacement_members.get(&op.id))
            .copied();
        if previous.is_some() && preceding.is_none() {
            return Err(ApplyError::ConflictingId);
        }
        if let Some(transaction) = preceding {
            let members = &self.replacement_ids[&transaction];
            if members.len() != texts.len() + hides.len() {
                return Err(ApplyError::ConflictingId);
            }
            for text in texts {
                let old = self
                    .text_winner(text.object)
                    .ok_or(ApplyError::ConflictingId)?;
                if self.replacement_members.get(&old.id) != Some(&transaction)
                    || old.visible == text.visible
                    || old.page != text.page
                    || (old.clock, old.id) >= (text.clock, text.id)
                {
                    return Err(ApplyError::ConflictingId);
                }
            }
            for hide in hides {
                if self.replacement_members.get(&hide.parent) != Some(&transaction)
                    || self.owned_fields(hide.target, hide.parent, edit::VISIBILITY, 0)
                        != edit::VISIBILITY
                    || self
                        .winner(hide.target)
                        .is_none_or(|old| old.visible == hide.visible)
                {
                    return Err(ApplyError::ConflictingId);
                }
            }
        } else if !texts[0].visible
            || texts
                .iter()
                .any(|text| self.text_winner(text.object).is_some())
        {
            return Err(ApplyError::ConflictingId);
        }
        for hide in hides {
            if (preceding.is_none()
                && (hide.parent != 0 || self.winner(hide.target).is_some_and(|op| !op.visible)))
                || self
                    .field_versions
                    .get(&hide.target)
                    .is_some_and(|versions| versions[0] >= hide.order())
            {
                return Err(ApplyError::ConflictingId);
            }
        }
        Ok(Outcome::Applied)
    }

    pub fn apply_ink_replacement(
        &mut self,
        texts: &[text::TextEdit],
        hides: &[edit::Edit],
    ) -> Result<Outcome, ApplyError> {
        let outcome = self.validate_ink_replacement(texts, hides)?;
        if outcome == Outcome::Duplicate {
            return Ok(outcome);
        }
        let transaction = texts[0].id;
        let members: Vec<_> = texts
            .iter()
            .map(|text| text.id)
            .chain(hides.iter().map(|hide| hide.id))
            .collect();
        for &id in &members {
            self.replacement_members.insert(id, transaction);
        }
        self.replacement_ids.insert(transaction, members);
        // Preflight covers aggregate capacity and cross-register IDs. No
        // fallible validation remains between the two register updates.
        for text in texts {
            self.text_winners.insert(text.object, text.id);
            self.max_clock = self.max_clock.max(text.clock);
            self.text_operations.insert(text.id, text.clone());
        }
        let mut dirty = BTreeMap::new();
        for &hide in hides {
            self.apply_validated_edit(hide, &mut dirty, true);
        }
        for (target, old_layer) in dirty {
            self.refresh_edit(target, old_layer);
        }
        Ok(Outcome::Applied)
    }

    pub fn pages(&self) -> &pages::Pages {
        &self.pages
    }

    pub fn validate_page(&self, edit: &pages::PageEdit) -> Result<Outcome, ApplyError> {
        if self.text_operations.contains_key(&edit.id)
            || self.strokes.contains_key(&edit.id)
            || self.edits.contains_key(&edit.id)
        {
            return Err(ApplyError::ConflictingId);
        }
        self.pages.validate(edit)
    }

    pub fn apply_page(&mut self, edit: pages::PageEdit) -> Result<Outcome, ApplyError> {
        self.validate_page(&edit)?;
        self.pages.apply(edit)
    }

    pub fn set_active_page(&mut self, page: Option<u128>) {
        self.active_page = page;
    }

    pub fn stroke_page(&self, id: u128) -> u128 {
        self.stroke_pages
            .get(&id)
            .copied()
            .unwrap_or(pages::FIRST_PAGE)
    }

    pub fn on_active_page(&self, id: u128) -> bool {
        self.active_page
            .is_none_or(|page| self.stroke_page(id) == page)
    }

    pub fn validate_page_stroke(&self, page: u128, stroke: &Stroke) -> Result<Outcome, ApplyError> {
        if page == 0 {
            return Err(ApplyError::InvalidStroke);
        }
        let outcome = self.validate_geometry(stroke)?;
        if outcome == Outcome::Duplicate && self.stroke_page(stroke.id) != page {
            return Err(ApplyError::ConflictingId);
        }
        Ok(outcome)
    }

    pub fn apply_page_stroke(&mut self, page: u128, stroke: Stroke) -> Result<Outcome, ApplyError> {
        let outcome = self.validate_page_stroke(page, &stroke)?;
        if outcome == Outcome::Duplicate {
            return Ok(outcome);
        }
        self.stroke_pages.insert(stroke.id, page);
        self.total_points += stroke.points.len();
        let id = stroke.id;
        self.strokes.insert(id, stroke);
        self.refresh(id);
        Ok(Outcome::Applied)
    }

    pub fn validate_stroke(&self, stroke: &Stroke) -> Result<Outcome, ApplyError> {
        self.validate_page_stroke(pages::FIRST_PAGE, stroke)
    }

    fn validate_geometry(&self, stroke: &Stroke) -> Result<Outcome, ApplyError> {
        if stroke.id == 0
            || stroke.points.is_empty()
            || stroke.points.len() > MAX_POINTS
            || !stroke.width.is_finite()
            || !(0.1..=100.0).contains(&stroke.width)
            || stroke.points.iter().any(|p| {
                !p.x.is_finite()
                    || !p.y.is_finite()
                    || p.x.abs() > 1_000_000.0
                    || p.y.abs() > 1_000_000.0
            })
        {
            return Err(ApplyError::InvalidStroke);
        }
        if self.text_operations.contains_key(&stroke.id)
            || self.edits.contains_key(&stroke.id)
            || self.pages.operation(stroke.id).is_some()
        {
            return Err(ApplyError::ConflictingId);
        }
        if let Some(previous) = self.strokes.get(&stroke.id) {
            return if previous == stroke {
                Ok(Outcome::Duplicate)
            } else {
                Err(ApplyError::ConflictingId)
            };
        }
        if self.strokes.len() >= MAX_STROKES
            || self.total_points + stroke.points.len() > MAX_TOTAL_POINTS
        {
            return Err(ApplyError::Capacity);
        }
        Ok(Outcome::Applied)
    }

    pub fn apply_stroke(&mut self, stroke: Stroke) -> Result<Outcome, ApplyError> {
        self.apply_page_stroke(pages::FIRST_PAGE, stroke)
    }

    pub fn stroke(&self, id: u128) -> Option<&Stroke> {
        self.strokes.get(&id)
    }

    pub fn strokes(&self) -> impl Iterator<Item = &Stroke> {
        self.projected
            .values()
            .filter(|stroke| self.on_active_page(stroke.id))
    }
    pub fn base_strokes(&self) -> impl Iterator<Item = &Stroke> {
        self.strokes.values()
    }
    pub fn edits(&self) -> impl Iterator<Item = &edit::Edit> {
        self.edits.values()
    }
    pub fn max_edit_clock(&self) -> u64 {
        self.max_clock
    }

    pub(crate) fn geometry_candidates(
        &self,
        low: Point,
        high: Point,
        radius: f64,
    ) -> impl Iterator<Item = &Stroke> {
        self.bounds.iter().filter_map(move |(id, (a, b))| {
            if !self.on_active_page(*id) {
                return None;
            }
            let stroke = self.geometry.get(id)?;
            let margin = radius + stroke.width * 0.5;
            (a.x <= high.x + margin
                && b.x >= low.x - margin
                && a.y <= high.y + margin
                && b.y >= low.y - margin)
                .then_some(stroke)
        })
    }

    pub fn edit(&self, id: u128) -> Option<&edit::Edit> {
        self.edits.get(&id)
    }
    pub fn winner(&self, id: u128) -> Option<edit::Edit> {
        self.winners.get(&id).copied()
    }
    pub fn validate_edit(&self, op: edit::Edit) -> Result<Outcome, ApplyError> {
        if !op.valid() {
            return Err(ApplyError::InvalidStroke);
        }
        if self.replacement_members.contains_key(&op.id) {
            return Err(ApplyError::ConflictingId);
        }
        if self.text_operations.contains_key(&op.id)
            || self.strokes.contains_key(&op.id)
            || self.pages.operation(op.id).is_some()
        {
            return Err(ApplyError::ConflictingId);
        }
        if let Some(previous) = self.edits.get(&op.id) {
            return if *previous == op {
                Ok(Outcome::Duplicate)
            } else {
                Err(ApplyError::ConflictingId)
            };
        }
        if self.edits.len() >= 100_000 {
            return Err(ApplyError::Capacity);
        }
        Ok(Outcome::Applied)
    }
    pub fn apply_edit(&mut self, op: edit::Edit) -> Result<Outcome, ApplyError> {
        if self.validate_edit(op)? == Outcome::Duplicate {
            return Ok(Outcome::Duplicate);
        }
        self.apply_validated_edit(op, &mut BTreeMap::new(), false);
        Ok(Outcome::Applied)
    }

    /// Validate the complete segment transaction before changing any field.
    /// Refresh each affected object once, not once per erased segment.
    pub fn apply_segment_batch(&mut self, ops: &[edit::Edit]) -> Result<(), ApplyError> {
        self.apply_edit_batch(ops, edit::SEGMENT)
    }

    pub fn visible_page_objects(&self) -> Vec<u128> {
        self.strokes()
            .map(|stroke| stroke.id)
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    /// Clear uses the existing visibility register, not a second document model.
    pub fn prepare_clear(&self, ids: &[u128], author: u128) -> Result<Vec<edit::Edit>, ApplyError> {
        let targets = self.visible_page_objects();
        self.prepare_hide(&targets, ids, author)
    }

    /// The same visibility operations serve clear and selected ink conversion.
    pub fn prepare_hide(
        &self,
        targets: &[u128],
        ids: &[u128],
        author: u128,
    ) -> Result<Vec<edit::Edit>, ApplyError> {
        if ids.len() != targets.len() || self.edits.len() + ids.len() > 100_000 {
            return Err(ApplyError::Capacity);
        }
        let mut unique = std::collections::BTreeSet::new();
        let mut clock = self.max_edit_clock();
        let mut result = Vec::with_capacity(ids.len());
        let mut selected = std::collections::BTreeSet::new();
        for (&target, &id) in targets.iter().zip(ids) {
            if !selected.insert(target)
                || !self.on_active_page(target)
                || self.stroke(target).is_none()
                || self.winner(target).is_some_and(|op| !op.visible)
            {
                return Err(ApplyError::InvalidStroke);
            }
            if !unique.insert(id) {
                return Err(ApplyError::ConflictingId);
            }
            clock = clock.checked_add(1).ok_or(ApplyError::Capacity)?;
            let mut op = edit::Edit::identity(target);
            op.id = id;
            op.clock = clock;
            op.author = author;
            op.mask = edit::VISIBILITY;
            op.visible = false;
            if self.validate_edit(op)? != Outcome::Applied {
                return Err(ApplyError::ConflictingId);
            }
            result.push(op);
        }
        Ok(result)
    }

    pub fn apply_clear_batch(&mut self, ops: &[edit::Edit]) -> Result<(), ApplyError> {
        self.apply_edit_batch(ops, edit::VISIBILITY)
    }

    fn apply_edit_batch(&mut self, ops: &[edit::Edit], mask: u8) -> Result<(), ApplyError> {
        if self.edits.len() + ops.len() > 100_000 {
            return Err(ApplyError::Capacity);
        }
        let mut ids = std::collections::BTreeSet::new();
        for &op in ops {
            if op.mask != mask || !ids.insert(op.id) {
                return Err(ApplyError::InvalidStroke);
            }
            if self.validate_edit(op)? != Outcome::Applied {
                return Err(ApplyError::ConflictingId);
            }
        }
        let mut dirty = BTreeMap::new();
        for &op in ops {
            self.apply_validated_edit(op, &mut dirty, true);
        }
        for (target, old_layer) in dirty {
            self.refresh_edit(target, old_layer);
        }
        Ok(())
    }

    fn apply_validated_edit(
        &mut self,
        op: edit::Edit,
        dirty: &mut BTreeMap<u128, i32>,
        deferred: bool,
    ) {
        self.edits.insert(op.id, op);
        self.max_clock = self.max_clock.max(op.clock);
        let old_layer = self.winners.get(&op.target).map_or(0, |e| e.layer);
        let mut changed = false;
        if op.mask == edit::SEGMENT {
            let key = (op.target, op.segment);
            if self
                .segment_versions
                .get(&key)
                .is_none_or(|old| old.order() < op.order())
            {
                self.segment_versions.insert(key, op);
                changed = true;
            }
        } else {
            let winner = self
                .winners
                .entry(op.target)
                .or_insert_with(|| edit::Edit::identity(op.target));
            let versions = self.field_versions.entry(op.target).or_default();
            for (index, field) in edit::FIELDS.into_iter().enumerate() {
                if op.mask & field != 0 && versions[index] < op.order() {
                    versions[index] = op.order();
                    winner.merge_field(op, field);
                    changed = true;
                }
            }
        }
        if changed {
            if deferred {
                dirty.entry(op.target).or_insert(old_layer);
            } else {
                self.refresh_edit(op.target, old_layer);
            }
        }
    }

    fn refresh_edit(&mut self, target: u128, old_layer: i32) {
        let keys: Vec<_> = self
            .projected
            .range((old_layer, target, 0)..=(old_layer, target, u32::MAX))
            .map(|(key, _)| *key)
            .collect();
        for key in keys {
            self.projected.remove(&key);
        }
        self.refresh(target);
    }

    pub fn is_current_edit(&self, op: edit::Edit) -> bool {
        if op.mask == edit::SEGMENT {
            return self
                .segment_versions
                .get(&(op.target, op.segment))
                .is_some_and(|e| e.id == op.id);
        }
        self.field_versions.get(&op.target).is_some_and(|versions| {
            edit::FIELDS
                .iter()
                .enumerate()
                .all(|(i, f)| op.mask & f == 0 || versions[i] == op.order())
        })
    }

    /// Return the subset still owned by an exact operation.
    /// This is a local undo guard, not a second conflict resolution engine.
    pub fn owned_fields(&self, target: u128, operation: u128, mask: u8, segment: u32) -> u8 {
        if mask == edit::SEGMENT {
            return if self
                .segment_versions
                .get(&(target, segment))
                .is_some_and(|e| e.id == operation)
            {
                mask
            } else {
                0
            };
        }
        if operation == 0 {
            return if self.strokes.contains_key(&target)
                && self
                    .field_versions
                    .get(&target)
                    .is_none_or(|versions| versions[0] == (0, 0))
            {
                mask & edit::VISIBILITY
            } else {
                0
            };
        }
        let Some(versions) = self.field_versions.get(&target) else {
            return 0;
        };
        edit::FIELDS
            .into_iter()
            .zip(versions)
            .fold(0, |owned, (field, version)| {
                if mask & field != 0 && version.1 == operation {
                    owned | field
                } else {
                    owned
                }
            })
    }

    pub fn segment_visible(&self, id: u128, index: u32) -> bool {
        self.segment_versions
            .get(&(id, index))
            .is_none_or(|op| op.visible)
    }

    /// The original segment index is stable across transforms and replay.
    /// Split only the display projection; no synthetic durable objects or IDs.
    pub fn fragments(&self, id: u128, offset: Point) -> Vec<Stroke> {
        self.fragments_excluding(id, offset, &[])
    }

    /// The gesture's sorted hit list affects rendering only; it never
    /// changes durable visibility or field versions before commit.
    pub fn fragments_excluding(
        &self,
        id: u128,
        offset: Point,
        hits: &[(u128, u32)],
    ) -> Vec<Stroke> {
        let visible =
            |index| self.segment_visible(id, index) && hits.binary_search(&(id, index)).is_err();
        let Some(base) = self.strokes.get(&id) else {
            return Vec::new();
        };
        let mut op = self
            .winners
            .get(&id)
            .copied()
            .unwrap_or_else(|| edit::Edit::identity(id));
        if !op.visible {
            return Vec::new();
        }
        op.translation.x = (op.translation.x + offset.x).clamp(-1e6, 1e6);
        op.translation.y = (op.translation.y + offset.y).clamp(-1e6, 1e6);
        let stroke = op.project(base);
        if stroke.points.len() == 1 {
            return if visible(0) { vec![stroke] } else { Vec::new() };
        }
        let mut out = Vec::new();
        let mut start = None;
        for i in 0..stroke.points.len() - 1 {
            if visible(i as u32) {
                start.get_or_insert(i);
            } else if let Some(first) = start.take() {
                out.push(Stroke {
                    points: stroke.points[first..=i].to_vec(),
                    id,
                    rgba: stroke.rgba,
                    width: stroke.width,
                });
            }
        }
        if let Some(first) = start {
            out.push(Stroke {
                points: stroke.points[first..].to_vec(),
                id,
                rgba: stroke.rgba,
                width: stroke.width,
            });
        }
        out
    }

    /// Rebuild only touched objects; untouched objects retain canonical
    /// projection and draw order. The returned list is a transient view.
    pub fn eraser_projection(&self, hits: &[(u128, u32)]) -> Vec<Stroke> {
        let mut output = Vec::new();
        let mut previous = None;
        for (&(_, id, _), fragment) in &self.projected {
            if !self.on_active_page(id) {
                continue;
            }
            let touched = hits
                .binary_search_by_key(&id, |(target, _)| *target)
                .is_ok();
            if touched {
                if previous != Some(id) {
                    output.extend(self.fragments_excluding(id, Point { x: 0., y: 0. }, hits));
                }
            } else {
                output.push(fragment.clone());
            }
            previous = Some(id);
        }
        output
    }

    pub fn nearest_segment(&self, x: f64, y: f64, radius: f64) -> Option<(u128, u32)> {
        if !x.is_finite() || !y.is_finite() || !(0.1..=1000.).contains(&radius) {
            return None;
        }
        let mut best: Option<(f64, i32, u128, u32)> = None;
        let point = Point { x, y };
        for s in self.geometry_candidates(point, point, radius) {
            let op = self
                .winner(s.id)
                .unwrap_or_else(|| edit::Edit::identity(s.id));
            for index in 0..s.points.len().saturating_sub(1).max(1) {
                if !self.segment_visible(s.id, index as u32) {
                    continue;
                }
                let a = s.points[index];
                let b = s.points[(index + 1).min(s.points.len() - 1)];
                let dx = b.x - a.x;
                let dy = b.y - a.y;
                let norm = dx * dx + dy * dy;
                let t = if norm == 0. {
                    0.
                } else {
                    ((x - a.x) * dx + (y - a.y) * dy) / norm
                }
                .clamp(0., 1.);
                let distance = (a.x + t * dx - x).hypot(a.y + t * dy - y);
                if distance > radius + s.width * 0.5 {
                    continue;
                }
                let candidate = (distance, op.layer, s.id, index as u32);
                if best.is_none_or(|old| {
                    distance < old.0
                        || (distance == old.0
                            && (op.layer, s.id, index as u32) > (old.1, old.2, old.3))
                }) {
                    best = Some(candidate);
                }
            }
        }
        best.map(|(_, _, id, index)| (id, index))
    }

    fn refresh(&mut self, id: u128) {
        self.geometry.remove(&id);
        self.bounds.remove(&id);
        let op = self.winner(id).unwrap_or_else(|| edit::Edit::identity(id));
        if let Some(base) = self.strokes.get(&id).filter(|_| op.visible) {
            let stroke = op.project(base);
            let mut low = stroke.points[0];
            let mut high = low;
            for p in &stroke.points {
                low.x = low.x.min(p.x);
                low.y = low.y.min(p.y);
                high.x = high.x.max(p.x);
                high.y = high.y.max(p.y);
            }
            self.bounds.insert(id, (low, high));
            self.geometry.insert(id, stroke);
        }
        let layer = op.layer;
        for (index, fragment) in self
            .fragments(id, Point { x: 0., y: 0. })
            .into_iter()
            .enumerate()
        {
            self.projected.insert((layer, id, index as u32), fragment);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke() -> Stroke {
        Stroke {
            id: 1,
            points: vec![Point { x: 1.0, y: 2.0 }],
            rgba: [0, 0, 0, 255],
            width: 2.0,
        }
    }

    #[test]
    fn repeat_is_idempotent() {
        let mut board = Board::default();
        assert_eq!(board.apply_stroke(stroke()), Ok(Outcome::Applied));
        assert_eq!(board.apply_stroke(stroke()), Ok(Outcome::Duplicate));
        assert_eq!(board.strokes().count(), 1);
    }

    #[test]
    fn conflicting_id_preserves_existing_geometry() {
        let mut board = Board::default();
        board.apply_stroke(stroke()).unwrap();
        let mut conflicting = stroke();
        conflicting.points[0].x = 4.0;
        assert_eq!(
            board.apply_stroke(conflicting),
            Err(ApplyError::ConflictingId)
        );
        assert_eq!(board.strokes().next(), Some(&stroke()));
    }

    #[test]
    fn legacy_entry_cannot_rebind_an_existing_stroke_to_first_page() {
        let mut board = Board::default();
        assert_eq!(board.apply_page_stroke(2, stroke()), Ok(Outcome::Applied));
        assert_eq!(
            board.validate_stroke(&stroke()),
            Err(ApplyError::ConflictingId)
        );
        assert_eq!(board.apply_stroke(stroke()), Err(ApplyError::ConflictingId));
        assert_eq!(board.apply_page_stroke(2, stroke()), Ok(Outcome::Duplicate));
        assert_eq!(board.stroke_page(1), 2);
    }

    #[test]
    fn rejects_nonfinite_and_empty_geometry() {
        let mut board = Board::default();
        let mut invalid = stroke();
        invalid.points[0].x = f64::NAN;
        assert_eq!(board.apply_stroke(invalid), Err(ApplyError::InvalidStroke));
        let mut invalid = stroke();
        invalid.points.clear();
        assert_eq!(board.apply_stroke(invalid), Err(ApplyError::InvalidStroke));
        assert_eq!(board.strokes().count(), 0);
    }
}
