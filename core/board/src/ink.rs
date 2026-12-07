use crate::Point;

#[derive(Clone, Copy, Debug)]
pub struct InkProfile {
    stabilization: f64,
}

impl InkProfile {
    pub fn new(stabilization: f64) -> Option<Self> {
        (0.0..=1.0)
            .contains(&stabilization)
            .then_some(Self { stabilization })
    }

    pub fn strength(self) -> f64 {
        self.stabilization
    }

    // Three-point local filter: retains endpoints and sharp corners.
    // No synthetic pressure, no invented samples, no cross-stroke joining.
    pub fn finalize(self, points: &mut [Point]) {
        if points.len() < 3 || self.stabilization == 0.0 {
            return;
        }
        let mut previous = points[0];
        for i in 1..points.len() - 1 {
            let current = points[i];
            let next = points[i + 1];
            let ax = current.x - previous.x;
            let ay = current.y - previous.y;
            let bx = next.x - current.x;
            let by = next.y - current.y;
            let norm = ax.hypot(ay) * bx.hypot(by);
            if norm > 0.0 && (ax * bx + ay * by) / norm > 0.85 {
                // Reduce correction on larger movement, and retain sharp corners.
                let distance = (ax.hypot(ay) + bx.hypot(by)) * 0.5;
                let adaptive = 1.0 / (1.0 + distance / 12.0);
                let weight = self.stabilization * 0.25 * adaptive;
                points[i] = Point {
                    x: current.x + weight * (previous.x + next.x - 2.0 * current.x),
                    y: current.y + weight * (previous.y + next.y - 2.0 * current.y),
                };
            }
            previous = current;
        }
    }
}
