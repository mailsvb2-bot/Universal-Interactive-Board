//! Pure document operations. No network, UI or platform effects.
use std::collections::BTreeMap;

pub mod coordinates;
pub mod edit;
pub mod ink;
pub mod input;
pub mod input_profile;
#[cfg(not(target_arch = "wasm32"))]
pub mod journal;
pub mod preview;
pub mod protocol;
#[cfg(not(target_arch = "wasm32"))]
mod reconcile;
pub mod resource;
#[cfg(not(target_arch = "wasm32"))]
pub mod runtime;
#[cfg(not(target_arch = "wasm32"))]
pub mod session;
#[cfg(not(target_arch = "wasm32"))]
pub mod sync;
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
    strokes: BTreeMap<u128, Stroke>,
    total_points: usize,
    edits: BTreeMap<u128, edit::Edit>,
    winners: BTreeMap<u128, edit::Edit>,
    projected: BTreeMap<(i32, u128), Stroke>,
}

impl Board {
    pub fn validate_stroke(&self, stroke: &Stroke) -> Result<Outcome, ApplyError> {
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
        if self.edits.contains_key(&stroke.id) {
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
        if self.validate_stroke(&stroke)? == Outcome::Duplicate {
            return Ok(Outcome::Duplicate);
        }
        self.total_points += stroke.points.len();
        let id = stroke.id;
        self.strokes.insert(id, stroke);
        self.refresh(id);
        Ok(Outcome::Applied)
    }

    pub fn stroke(&self, id: u128) -> Option<&Stroke> {
        self.strokes.get(&id)
    }

    pub fn strokes(&self) -> impl Iterator<Item = &Stroke> {
        self.projected.values()
    }
    pub fn base_strokes(&self) -> impl Iterator<Item = &Stroke> {
        self.strokes.values()
    }
    pub fn edits(&self) -> impl Iterator<Item = &edit::Edit> {
        self.edits.values()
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
        if self.strokes.contains_key(&op.id) {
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
        self.edits.insert(op.id, op);
        if self
            .winners
            .get(&op.target)
            .is_none_or(|old| old.order() < op.order())
        {
            let old_layer = self.winners.get(&op.target).map_or(0, |e| e.layer);
            self.projected.remove(&(old_layer, op.target));
            self.winners.insert(op.target, op);
            self.refresh(op.target);
        }
        Ok(Outcome::Applied)
    }
    fn refresh(&mut self, id: u128) {
        if let Some(base) = self.strokes.get(&id) {
            match self.winners.get(&id) {
                Some(op) if !op.visible => {}
                Some(op) => {
                    self.projected.insert((op.layer, id), op.project(base));
                }
                None => {
                    self.projected.insert((0, id), base.clone());
                }
            }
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
