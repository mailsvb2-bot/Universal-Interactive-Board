//! Immutable document operations, with deterministic last-writer ordering.
//! Operation IDs are distinct from object IDs; replay is independent of arrival order.
use crate::{Point, Stroke};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Edit {
    pub id: u128,
    pub target: u128,
    pub clock: u64,
    pub visible: bool,
    pub translation: Point,
    pub scale: f64,
    pub rotation: f64,
    pub layer: i32,
}

impl Edit {
    pub fn valid(self) -> bool {
        self.id != 0
            && self.target != 0
            && self.id != self.target
            && self.clock != 0
            && (0.05..=20.).contains(&self.scale)
            && (-3600.0..=3600.0).contains(&self.rotation)
            && (-1000..=1000).contains(&self.layer)
            && self.translation.x.is_finite()
            && self.translation.y.is_finite()
            && self.translation.x.abs() <= 1e6
            && self.translation.y.abs() <= 1e6
    }
    pub fn order(self) -> (u64, u128) {
        (self.clock, self.id)
    }
    pub fn project(self, base: &Stroke) -> Stroke {
        let mut stroke = base.clone();
        let anchor = base.points[0];
        let (sin, cos) = self.rotation.to_radians().sin_cos();
        for p in &mut stroke.points {
            let x = (p.x - anchor.x) * self.scale;
            let y = (p.y - anchor.y) * self.scale;
            p.x = (anchor.x + x * cos - y * sin + self.translation.x).clamp(-1e6, 1e6);
            p.y = (anchor.y + x * sin + y * cos + self.translation.y).clamp(-1e6, 1e6);
        }
        stroke.width = (stroke.width * self.scale).clamp(0.1, 100.);
        stroke
    }
}
