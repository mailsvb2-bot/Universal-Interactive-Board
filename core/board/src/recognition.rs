//! Conservative, deterministic recognition of single-stroke geometry.
use crate::Point;

fn distance(a: Point, b: Point) -> f64 {
    (a.x - b.x).hypot(a.y - b.y)
}

fn segment_distance(p: Point, a: Point, b: Point) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let length = dx * dx + dy * dy;
    if length <= f64::EPSILON {
        return distance(p, a);
    }
    let t = (((p.x - a.x) * dx + (p.y - a.y) * dy) / length).clamp(0., 1.);
    distance(
        p,
        Point {
            x: a.x + t * dx,
            y: a.y + t * dy,
        },
    )
}

/// Unknown ink is not changed. The caller retains the original journal stroke.
pub fn recognize(points: &[Point]) -> Option<Vec<Point>> {
    if points.len() < 5
        || points.len() > crate::MAX_POINTS
        || points.iter().any(|p| !p.x.is_finite() || !p.y.is_finite())
    {
        return None;
    }
    let first = points[0];
    let last = *points.last()?;
    let length: f64 = points.windows(2).map(|p| distance(p[0], p[1])).sum();
    let chord = distance(first, last);
    if chord >= 25.
        && length <= chord * 1.08
        && points
            .iter()
            .all(|p| segment_distance(*p, first, last) <= 2.5_f64.max(chord * 0.025))
    {
        return Some(vec![first, last]);
    }
    let (mut low, mut high) = (first, first);
    for p in points {
        low.x = low.x.min(p.x);
        low.y = low.y.min(p.y);
        high.x = high.x.max(p.x);
        high.y = high.y.max(p.y);
    }
    let rx = (high.x - low.x) / 2.;
    let ry = (high.y - low.y) / 2.;
    if rx.min(ry) < 15.
        || rx.max(ry) / rx.min(ry) > 4.
        || chord > rx.min(ry) * 0.30
        || points.len() < 16
    {
        return None;
    }
    if let Some(polygon) = recognize_polygon(points, low, high, length) {
        return Some(polygon);
    }
    let center = Point {
        x: low.x + rx,
        y: low.y + ry,
    };
    let mut previous: Option<f64> = None;
    let mut winding = 0_f64;
    let mut travel = 0.;
    let mut error = 0.;
    let mut occupied = [false; 12];
    let tau = std::f64::consts::TAU;
    let pi = std::f64::consts::PI;
    for p in points {
        let x = (p.x - center.x) / rx;
        let y = (p.y - center.y) / ry;
        let residual = (x.hypot(y) - 1.).abs();
        if residual > 0.19 {
            return None;
        }
        error += residual;
        let angle = y.atan2(x);
        let bin = ((angle.rem_euclid(tau) / tau * 12.) as usize).min(11);
        occupied[bin] = true;
        if let Some(old) = previous {
            let delta = (angle - old + pi).rem_euclid(tau) - pi;
            winding += delta;
            travel += delta.abs();
        }
        previous = Some(angle);
    }
    if error / points.len() as f64 > 0.085
        || occupied.iter().any(|v| !v)
        || !(5.7..=6.7).contains(&winding.abs())
        || travel > winding.abs() * 1.12
    {
        return None;
    }
    let (rx, ry) = if (rx - ry).abs() / rx.max(ry) < 0.12 {
        let radius = (rx + ry) / 2.;
        (radius, radius)
    } else {
        (rx, ry)
    };
    Some(
        (0..=96)
            .map(|i| {
                let angle = tau * f64::from(i) / 96.;
                Point {
                    x: center.x + rx * angle.cos(),
                    y: center.y + ry * angle.sin(),
                }
            })
            .collect(),
    )
}

/** Fit a closed, convex three- or four-sided polygon to ordered ink.
 * Reject retracing, concavity, extra corners and excessive residuals.
 */
fn recognize_polygon(points: &[Point], low: Point, high: Point, length: f64) -> Option<Vec<Point>> {
    let diagonal = distance(low, high);
    let tolerance = diagonal * 0.045;
    // Remove the duplicated closure point, then split the ring at a farthest pair.
    let ring = &points[..points.len() - 1];
    let farthest = |origin: Point| {
        ring.iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| distance(**a, origin).total_cmp(&distance(**b, origin)))
            .map(|(i, _)| i)
    };
    let a = farthest(ring[0])?;
    let b = farthest(ring[a])?;
    let (a, b) = (a.min(b), a.max(b));
    if a == b {
        return None;
    }
    let mut second = ring[b..].to_vec();
    second.extend_from_slice(&ring[..=a]);
    let first = &ring[a..=b];
    let mut vertices = simplify_chain(first, tolerance)?;
    vertices.extend(simplify_chain(&second, tolerance)?.into_iter().skip(1));
    if vertices.len() != 4 && vertices.len() != 5 {
        return None;
    }
    let count = vertices.len() - 1;
    let mut sign = 0_f64;
    let mut perimeter = 0.;
    for i in 0..count {
        let p = vertices[i];
        let q = vertices[(i + 1) % count];
        let r = vertices[(i + 2) % count];
        let u = (q.x - p.x, q.y - p.y);
        let v = (r.x - q.x, r.y - q.y);
        let side = u.0.hypot(u.1);
        let next = v.0.hypot(v.1);
        if side < diagonal * 0.18 || next < diagonal * 0.18 {
            return None;
        }
        let cross = (u.0 * v.1 - u.1 * v.0) / (side * next);
        if cross.abs() < 0.35 || (sign != 0. && sign != cross.signum()) {
            return None;
        }
        sign = cross.signum();
        perimeter += side;
    }
    if !(0.9..=1.15).contains(&(length / perimeter)) {
        return None;
    }
    // Fit only if every original sample is close to the fitted boundary.
    if points.iter().any(|p| {
        vertices
            .windows(2)
            .all(|edge| segment_distance(*p, edge[0], edge[1]) > tolerance)
    }) {
        return None;
    }
    Some(vertices)
}

fn simplify_chain(points: &[Point], tolerance: f64) -> Option<Vec<Point>> {
    let mut stack = vec![(0, points.len() - 1)];
    let mut indices = vec![0];
    while let Some((start, end)) = stack.pop() {
        let farthest = (start + 1..end)
            .map(|i| (i, segment_distance(points[i], points[start], points[end])))
            .max_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((i, _)) = farthest.filter(|(_, d)| *d > tolerance) {
            if stack.len() + indices.len() > 5 {
                return None;
            }
            stack.push((i, end));
            stack.push((start, i));
        } else {
            indices.push(end);
            if indices.len() > 5 {
                return None;
            }
        }
    }
    Some(indices.into_iter().map(|i| points[i]).collect())
}
