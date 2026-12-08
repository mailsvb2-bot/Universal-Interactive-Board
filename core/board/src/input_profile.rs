//! Device-independent input calibration and explicit drawing tool policy.
//! No pressure, tilt or hover is synthesized from touch coordinates.
use crate::{coordinates::Viewport, Point, Stroke};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Device {
    #[default]
    Finger,
    Stylus,
    Mouse,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tool {
    #[default]
    Pen,
    Marker,
    Line,
    Rectangle,
    Ellipse,
    Triangle,
    Diamond,
    Circle,
    Square,
}

impl TryFrom<u32> for Device {
    type Error = ();
    fn try_from(value: u32) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::Finger),
            1 => Ok(Self::Stylus),
            2 => Ok(Self::Mouse),
            _ => Err(()),
        }
    }
}
impl TryFrom<u32> for Tool {
    type Error = ();
    fn try_from(value: u32) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::Pen),
            1 => Ok(Self::Marker),
            2 => Ok(Self::Line),
            3 => Ok(Self::Rectangle),
            4 => Ok(Self::Ellipse),
            5 => Ok(Self::Triangle),
            6 => Ok(Self::Diamond),
            7 => Ok(Self::Circle),
            8 => Ok(Self::Square),
            _ => Err(()),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Calibration {
    offset: Point,
    sensitivity: f64,
}

impl Default for Calibration {
    fn default() -> Self {
        Self {
            offset: Point { x: 0., y: 0. },
            sensitivity: 1.,
        }
    }
}

impl Calibration {
    pub fn new(offset: Point, sensitivity: f64) -> Option<Self> {
        (offset.x.is_finite()
            && offset.y.is_finite()
            && offset.x.abs() <= 100.
            && offset.y.abs() <= 100.
            && (0.25..=4.).contains(&sensitivity))
        .then_some(Self {
            offset,
            sensitivity,
        })
    }

    /// The initial contact is the anchor; sensitivity changes relative motion,
    /// not the absolute position of the first contact.
    pub fn map(self, viewport: Viewport, anchor: Point, screen: Point) -> Option<Point> {
        viewport.to_world(Point {
            x: anchor.x + (screen.x - anchor.x) * self.sensitivity + self.offset.x,
            y: anchor.y + (screen.y - anchor.y) * self.sensitivity + self.offset.y,
        })
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct InputProfile {
    pub device: Device,
    pub tool: Tool,
    pub calibration: Calibration,
}

impl InputProfile {
    pub fn style(self, mut rgba: [u8; 4], width: f64) -> ([u8; 4], f64) {
        if self.tool == Tool::Marker {
            rgba[3] = rgba[3].min(96);
        }
        (rgba, width)
    }

    pub fn stabilize(self, requested: f64) -> f64 {
        requested
            * match self.device {
                Device::Finger => 1.,
                Device::Stylus => 0.5,
                Device::Mouse => 0.25,
            }
    }

    /// Geometry is finalized once, in the owner, and stored using the
    /// existing canonical stroke format. No renderer-specific shape semantics.
    pub fn geometry(self, stroke: &mut Stroke) {
        if matches!(self.tool, Tool::Pen | Tool::Marker) {
            return;
        }
        let Some(&first) = stroke.points.first() else {
            return;
        };
        let mut last = *stroke.points.last().unwrap();
        if matches!(self.tool, Tool::Circle | Tool::Square) {
            let side = (last.x - first.x).abs().max((last.y - first.y).abs());
            last.x = first.x + side.copysign(last.x - first.x);
            last.y = first.y + side.copysign(last.y - first.y);
        }
        stroke.points = match self.tool {
            Tool::Line => vec![first, last],
            Tool::Rectangle | Tool::Square => vec![
                first,
                Point {
                    x: last.x,
                    y: first.y,
                },
                last,
                Point {
                    x: first.x,
                    y: last.y,
                },
                first,
            ],
            Tool::Triangle => {
                let top = first.y.min(last.y);
                let bottom = first.y.max(last.y);
                let apex = Point {
                    x: (first.x + last.x) * 0.5,
                    y: top,
                };
                vec![
                    apex,
                    Point {
                        x: last.x,
                        y: bottom,
                    },
                    Point {
                        x: first.x,
                        y: bottom,
                    },
                    apex,
                ]
            }
            Tool::Diamond => {
                let cx = (first.x + last.x) * 0.5;
                let cy = (first.y + last.y) * 0.5;
                let top = Point { x: cx, y: first.y };
                vec![
                    top,
                    Point { x: last.x, y: cy },
                    Point { x: cx, y: last.y },
                    Point { x: first.x, y: cy },
                    top,
                ]
            }
            Tool::Ellipse | Tool::Circle => {
                let cx = (first.x + last.x) * 0.5;
                let cy = (first.y + last.y) * 0.5;
                let rx = (last.x - first.x).abs() * 0.5;
                let ry = (last.y - first.y).abs() * 0.5;
                (0..=96)
                    .map(|i| {
                        let angle = std::f64::consts::TAU * f64::from(i) / 96.;
                        Point {
                            x: cx + rx * angle.cos(),
                            y: cy + ry * angle.sin(),
                        }
                    })
                    .collect()
            }
            _ => unreachable!(),
        };
        if first == last {
            stroke.points = vec![first];
        }
    }
}
