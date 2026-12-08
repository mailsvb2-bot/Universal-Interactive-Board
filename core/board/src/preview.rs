//! Ephemeral stroke lifecycle; never mutates the durable document.
use crate::{Point, Stroke, MAX_POINTS};
use std::collections::BTreeMap;

const MAX_ACTIVE: usize = 50;
const MAX_BATCH: usize = 128;

#[derive(Debug, PartialEq, Eq)]
pub enum PreviewError {
    Invalid,
    Conflict,
    Missing,
    Gap,
    Capacity,
}

struct Active {
    stroke: Stroke,
    page: u128,
    next: u32,
}

#[derive(Default)]
pub struct Previews {
    active: BTreeMap<(u128, u128), Active>,
}

fn valid(point: Point) -> bool {
    point.x.is_finite() && point.y.is_finite() && point.x.abs() <= 1e6 && point.y.abs() <= 1e6
}

impl Previews {
    pub fn begin(&mut self, peer: u128, stroke: Stroke) -> Result<(), PreviewError> {
        self.begin_page(peer, crate::pages::FIRST_PAGE, stroke)
    }

    pub fn begin_page(
        &mut self,
        peer: u128,
        page: u128,
        stroke: Stroke,
    ) -> Result<(), PreviewError> {
        if page == 0
            || peer == 0
            || stroke.id == 0
            || stroke.points.len() != 1
            || !valid(stroke.points[0])
            || !(0.1..=100.0).contains(&stroke.width)
        {
            return Err(PreviewError::Invalid);
        }
        let key = (peer, stroke.id);
        if let Some(active) = self.active.get(&key) {
            return if active.page == page
                && active.stroke.rgba == stroke.rgba
                && active.stroke.width == stroke.width
                && active.stroke.points.first() == stroke.points.first()
            {
                Ok(())
            } else {
                Err(PreviewError::Conflict)
            };
        }
        if self.active.len() >= MAX_ACTIVE {
            return Err(PreviewError::Capacity);
        }
        self.active.insert(
            key,
            Active {
                stroke,
                page,
                next: 1,
            },
        );
        Ok(())
    }

    pub fn update(
        &mut self,
        peer: u128,
        id: u128,
        sequence: u32,
        points: &[Point],
    ) -> Result<(), PreviewError> {
        if points.is_empty() || points.len() > MAX_BATCH || !points.iter().copied().all(valid) {
            return Err(PreviewError::Invalid);
        }
        let active = self
            .active
            .get_mut(&(peer, id))
            .ok_or(PreviewError::Missing)?;
        if sequence != active.next {
            return Err(PreviewError::Gap);
        }
        if active.stroke.points.len() + points.len() > MAX_POINTS {
            return Err(PreviewError::Capacity);
        }
        active.next = active.next.checked_add(1).ok_or(PreviewError::Capacity)?;
        active.stroke.points.extend_from_slice(points);
        Ok(())
    }

    pub fn finish(&mut self, peer: u128, id: u128) {
        self.active.remove(&(peer, id));
    }

    pub fn finish_id(&mut self, id: u128) {
        self.active.retain(|(_, stroke_id), _| *stroke_id != id);
    }

    pub fn ids_for(&self, peer: u128) -> Vec<u128> {
        self.active
            .keys()
            .filter_map(|(owner, id)| (*owner == peer).then_some(*id))
            .collect()
    }

    pub fn disconnect(&mut self, peer: u128) {
        self.active.retain(|(owner, _), _| *owner != peer);
    }

    pub fn points(&self) -> usize {
        self.active
            .values()
            .map(|active| active.stroke.points.len())
            .sum()
    }

    pub fn page_strokes(&self, page: u128) -> impl Iterator<Item = &Stroke> {
        self.active
            .values()
            .filter(move |active| active.page == page)
            .map(|active| &active.stroke)
    }

    pub fn strokes(&self) -> impl Iterator<Item = &Stroke> {
        self.active.values().map(|active| &active.stroke)
    }
}
