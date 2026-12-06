use crate::Point;

#[derive(Clone, Copy, Debug)]
pub struct Viewport {
    origin: Point,
    scale: f64,
    offset: Point,
}

impl Viewport {
    pub fn new(origin: Point, scale: f64, offset: Point) -> Option<Self> {
        if !scale.is_finite()
            || !(0.01..=100.0).contains(&scale)
            || [origin.x, origin.y, offset.x, offset.y]
                .iter()
                .any(|v| !v.is_finite())
        {
            return None;
        }
        Some(Self {
            origin,
            scale,
            offset,
        })
    }

    pub fn to_world(self, screen: Point) -> Option<Point> {
        let p = Point {
            x: self.origin.x + (screen.x + self.offset.x) / self.scale,
            y: self.origin.y + (screen.y + self.offset.y) / self.scale,
        };
        (p.x.is_finite() && p.y.is_finite() && p.x.abs() <= 1e6 && p.y.abs() <= 1e6)
            .then_some(p)
    }
}
