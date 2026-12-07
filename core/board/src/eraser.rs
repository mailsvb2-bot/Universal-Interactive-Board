//! Bounded swept-disc hit testing in world coordinates.
//! The durable operation remains the existing per-segment Edit.
use crate::{Board, Point};
use std::collections::BTreeSet;

pub const MAX_ERASER_HITS: usize = 512;
pub const MAX_ERASER_SAMPLES: usize = 256;

fn cross(a: Point, b: Point, c: Point) -> f64 {
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}
fn distance_to_segment(p: Point, a: Point, b: Point) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let norm = dx * dx + dy * dy;
    let t = if norm == 0. {
        0.
    } else {
        ((p.x - a.x) * dx + (p.y - a.y) * dy) / norm
    }
    .clamp(0., 1.);
    (p.x - a.x - t * dx).hypot(p.y - a.y - t * dy)
}
fn distance(a: Point, b: Point, c: Point, d: Point) -> f64 {
    let (u, v, w, z) = (
        cross(a, b, c),
        cross(a, b, d),
        cross(c, d, a),
        cross(c, d, b),
    );
    if u * v < 0. && w * z < 0. {
        return 0.;
    }
    distance_to_segment(a, c, d)
        .min(distance_to_segment(b, c, d))
        .min(distance_to_segment(c, a, b))
        .min(distance_to_segment(d, a, b))
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SweepError {
    Invalid,
    Capacity,
}

impl Board {
    /// Hit all visible original segments touched by a continuous sampled path.
    /// No mutation occurs until the caller persists its canonical edit batch.
    pub fn sweep_segments(
        &self,
        path: &[Point],
        radius: f64,
    ) -> Result<Vec<(u128, u32)>, SweepError> {
        if path.is_empty()
            || path.len() > MAX_ERASER_SAMPLES
            || !(0.1..=1000.).contains(&radius)
            || path
                .iter()
                .any(|p| !p.x.is_finite() || !p.y.is_finite() || p.x.abs() > 1e6 || p.y.abs() > 1e6)
        {
            return Err(SweepError::Invalid);
        }
        let mut hits = BTreeSet::new();
        let mut low = path[0];
        let mut high = low;
        for p in path {
            low.x = low.x.min(p.x);
            low.y = low.y.min(p.y);
            high.x = high.x.max(p.x);
            high.y = high.y.max(p.y);
        }
        // Query the projection owned by Board; distant objects never enter
        // the expensive segment/path intersection loop.
        for stroke in self.geometry_candidates(low, high, radius) {
            let threshold = radius + stroke.width * 0.5;
            for index in 0..stroke.points.len().saturating_sub(1).max(1) {
                if !self.segment_visible(stroke.id, index as u32) {
                    continue;
                }
                let a = stroke.points[index];
                let b = stroke.points[(index + 1).min(stroke.points.len() - 1)];
                let hit = if path.len() == 1 {
                    distance_to_segment(path[0], a, b) <= threshold
                } else {
                    path.windows(2).any(|p| {
                        let c = p[0];
                        let d = p[1];
                        if a.x.min(b.x) > c.x.max(d.x) + threshold
                            || a.x.max(b.x) < c.x.min(d.x) - threshold
                            || a.y.min(b.y) > c.y.max(d.y) + threshold
                            || a.y.max(b.y) < c.y.min(d.y) - threshold
                        {
                            return false;
                        }
                        distance(a, b, c, d) <= threshold
                    })
                };
                if hit {
                    hits.insert((stroke.id, index as u32));
                    if hits.len() > MAX_ERASER_HITS {
                        return Err(SweepError::Capacity);
                    }
                }
            }
        }
        Ok(hits.into_iter().collect())
    }

    /// Build a complete validated batch before persistence.
    pub fn prepare_segment_batch(
        &self,
        hits: &[(u128, u32)],
        ids: &[u128],
        author: u128,
    ) -> Result<Vec<crate::edit::Edit>, crate::ApplyError> {
        use crate::{
            edit::{Edit, SEGMENT},
            ApplyError,
        };
        if hits.len() != ids.len()
            || hits.len() > MAX_ERASER_HITS
            || self.edits().count() + hits.len() > 100_000
        {
            return Err(ApplyError::Capacity);
        }
        let mut unique = BTreeSet::new();
        let mut clock = self.max_edit_clock();
        let mut result = Vec::with_capacity(hits.len());
        for (&(target, segment), &id) in hits.iter().zip(ids) {
            let base = self.stroke(target).ok_or(ApplyError::InvalidStroke)?;
            if segment as usize >= base.points.len().saturating_sub(1).max(1)
                || !unique.insert(id)
                || !self.segment_visible(target, segment)
            {
                return Err(ApplyError::InvalidStroke);
            }
            clock = clock.checked_add(1).ok_or(ApplyError::Capacity)?;
            let mut op = Edit::identity(target);
            op.id = id;
            op.clock = clock;
            op.author = author;
            op.mask = SEGMENT;
            op.segment = segment;
            op.visible = false;
            if self.validate_edit(op)? != crate::Outcome::Applied {
                return Err(ApplyError::ConflictingId);
            }
            result.push(op);
        }
        Ok(result)
    }
}
