//! Immutable document operations, with deterministic last-writer ordering.
//! Operation IDs are distinct from object IDs; replay is independent of arrival order.
use crate::{Point, Stroke, MAX_POINTS};
pub const VISIBILITY: u8 = 1;
pub const TRANSLATION: u8 = 2;
pub const SCALE: u8 = 4;
pub const ROTATION: u8 = 8;
pub const LAYER: u8 = 16;
pub const PROPERTIES: u8 = 31;
pub const SEGMENT: u8 = 32;
pub const FIELDS: [u8; 5] = [VISIBILITY, TRANSLATION, SCALE, ROTATION, LAYER];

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
    pub mask: u8,
    pub segment: u32,
    pub author: u128,
    pub parent: u128,
}

impl Edit {
    pub fn valid(self) -> bool {
        self.id != 0
            && self.target != 0
            && self.id != self.target
            && self.clock != 0
            && (self.parent == 0
                || (self.author != 0 && self.parent != self.id && self.parent != self.target))
            && ((self.mask != 0 && self.mask & !PROPERTIES == 0 && self.segment == 0)
                || (self.mask == SEGMENT && (self.segment as usize) < MAX_POINTS))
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
    pub fn merge_field(&mut self, other: Self, field: u8) {
        match field {
            VISIBILITY => self.visible = other.visible,
            TRANSLATION => self.translation = other.translation,
            SCALE => self.scale = other.scale,
            ROTATION => self.rotation = other.rotation,
            LAYER => self.layer = other.layer,
            _ => unreachable!(),
        }
    }

    pub fn identity(target: u128) -> Self {
        Self {
            id: 1,
            target,
            clock: 1,
            visible: true,
            translation: Point { x: 0., y: 0. },
            scale: 1.,
            rotation: 0.,
            layer: 0,
            mask: PROPERTIES,
            segment: 0,
            author: 0,
            parent: 0,
        }
    }

    pub fn project(self, base: &Stroke) -> Stroke {
        let mut stroke = base.clone();
        // Preserve the original coordinate bytes for identity projection.
        if self.scale == 1.
            && self.rotation == 0.
            && self.translation.x == 0.
            && self.translation.y == 0.
        {
            return stroke;
        }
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
