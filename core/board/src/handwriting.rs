//! Local, bounded template recognition for isolated handwritten glyphs.
//! No network, font lookup, document mutation or claimed universal OCR.
use crate::Point;

const GRID: usize = 16;
pub const MAX_DOCUMENT_STROKES: usize = 128;
const MAX_INPUT: usize = 8192;
const MAX_STROKES: usize = 32;

#[derive(Clone, Debug)]
pub struct Candidate {
    pub label: String,
    pub score: f64,
}

fn raster(strokes: &[Vec<Point>]) -> Option<[bool; GRID * GRID]> {
    if strokes.is_empty() || strokes.len() > MAX_STROKES {
        return None;
    }
    let count: usize = strokes.iter().map(Vec::len).sum();
    if !(2..=MAX_INPUT).contains(&count) || strokes.iter().any(Vec::is_empty) {
        return None;
    }
    let mut lo = Point {
        x: f64::INFINITY,
        y: f64::INFINITY,
    };
    let mut hi = Point {
        x: f64::NEG_INFINITY,
        y: f64::NEG_INFINITY,
    };
    for p in strokes.iter().flatten() {
        if !p.x.is_finite() || !p.y.is_finite() || p.x.abs() > 1e6 || p.y.abs() > 1e6 {
            return None;
        }
        lo.x = lo.x.min(p.x);
        lo.y = lo.y.min(p.y);
        hi.x = hi.x.max(p.x);
        hi.y = hi.y.max(p.y);
    }
    let span = (hi.x - lo.x).max(hi.y - lo.y);
    if span < 1e-6 {
        return None;
    }
    let scale = 12. / span;
    let ox = 7.5 - (hi.x - lo.x) * scale / 2.;
    let oy = 7.5 - (hi.y - lo.y) * scale / 2.;
    let project = |p: Point| ((p.x - lo.x) * scale + ox, (p.y - lo.y) * scale + oy);
    let mut grid = [false; GRID * GRID];
    let mut mark = |x: f64, y: f64| {
        let x = x.round().clamp(0., 15.) as usize;
        let y = y.round().clamp(0., 15.) as usize;
        grid[y * GRID + x] = true;
    };
    for stroke in strokes {
        let (x, y) = project(stroke[0]);
        mark(x, y);
        for pair in stroke.windows(2) {
            let (x, y) = project(pair[0]);
            let (u, v) = project(pair[1]);
            let steps = ((x - u).abs().max((y - v).abs()) * 2.).ceil().max(1.) as u32;
            for i in 1..=steps {
                let t = f64::from(i) / f64::from(steps);
                mark(x + (u - x) * t, y + (v - y) * t);
            }
        }
    }
    Some(grid)
}

fn distance(a: &[bool; GRID * GRID], b: &[bool; GRID * GRID]) -> f64 {
    fn directed(a: &[bool; GRID * GRID], b: &[bool; GRID * GRID]) -> f64 {
        let mut sum = 0.;
        let mut n = 0;
        for (i, _) in a.iter().enumerate().filter(|(_, v)| **v) {
            let mut best = 32.;
            for (j, _) in b.iter().enumerate().filter(|(_, v)| **v) {
                let dx = (i % GRID) as f64 - (j % GRID) as f64;
                let dy = (i / GRID) as f64 - (j / GRID) as f64;
                let d = dx.hypot(dy);
                if d < best {
                    best = d;
                }
            }
            sum += best;
            n += 1;
        }
        sum / f64::from(n.max(1))
    }
    (directed(a, b) + directed(b, a)) / 2.
}

// Explicit stroke prototypes for printed digits. Letters with overlapping
// shapes are deliberately excluded until a language-aware model is available.
const DIGITS: [(&str, &str); 10] = [
    ("0", "2,0 6,0 8,2 8,8 6,10 2,10 0,8 0,2 2,0"),
    ("1", "1,3 4,0 4,10"),
    ("2", "0,2 2,0 6,0 8,2 8,4 0,10 8,10"),
    ("3", "0,0 6,0 8,2 6,5 3,5 6,5 8,8 6,10 0,10"),
    ("4", "6,0 0,6 8,6;6,0 6,10"),
    ("5", "8,0 0,0 0,5 5,5 8,7 6,10 0,10"),
    ("6", "7,0 2,2 0,6 0,8 2,10 6,10 8,8 6,5 2,5 0,6"),
    ("7", "0,0 8,0 3,10"),
    ("8", "4,5 0,2 2,0 6,0 8,2 4,5 0,8 2,10 6,10 8,8 4,5"),
    ("9", "8,5 6,0 2,0 0,2 0,4 2,6 6,6 8,4 8,7 5,10"),
];

const LATIN: [(&str, &str); 26] = [
    ("A", "0,10 4,0 8,10;2,6 6,6"),
    ("B", "0,10 0,0 5,0 8,2 5,5 0,5;5,5 8,7 6,10 0,10"),
    ("C", "8,1 5,0 2,1 0,4 0,7 2,10 6,10 8,9"),
    ("D", "0,10 0,0 4,0 8,3 8,7 4,10 0,10"),
    ("E", "8,0 0,0 0,10 8,10;0,5 6,5"),
    ("F", "8,0 0,0 0,10;0,5 6,5"),
    ("G", "8,1 4,0 0,3 0,7 3,10 8,10 8,5 4,5"),
    ("H", "0,0 0,10;8,0 8,10;0,5 8,5"),
    ("I", "0,0 8,0;4,0 4,10;0,10 8,10"),
    ("J", "0,0 8,0 8,8 6,10 2,10 0,8"),
    ("K", "0,0 0,10;8,0 0,5 8,10"),
    ("L", "0,0 0,10 8,10"),
    ("M", "0,10 0,0 4,6 8,0 8,10"),
    ("N", "0,10 0,0 8,10 8,0"),
    ("O", "2,0 6,0 8,2 8,8 6,10 2,10 0,8 0,2 2,0"),
    ("P", "0,10 0,0 5,0 8,2 8,4 5,5 0,5"),
    ("Q", "2,0 6,0 8,2 8,8 6,10 2,10 0,8 0,2 2,0;5,7 9,11"),
    ("R", "0,10 0,0 5,0 8,2 8,4 5,5 0,5;4,5 8,10"),
    ("S", "8,1 5,0 2,0 0,2 2,4 6,6 8,8 6,10 2,10 0,9"),
    ("T", "0,0 8,0;4,0 4,10"),
    ("U", "0,0 0,7 2,10 6,10 8,7 8,0"),
    ("V", "0,0 4,10 8,0"),
    ("W", "0,0 2,10 4,4 6,10 8,0"),
    ("X", "0,0 8,10;8,0 0,10"),
    ("Y", "0,0 4,5 8,0;4,5 4,10"),
    ("Z", "0,0 8,0 0,10 8,10"),
];

const CYRILLIC: [(&str, &str); 33] = [
    ("А", "0,10 4,0 8,10;2,6 6,6"),
    ("Б", "8,0 0,0 0,10 6,10 8,8 6,5 0,5"),
    ("В", "0,10 0,0 5,0 8,2 5,5 0,5;5,5 8,7 6,10 0,10"),
    ("Г", "8,0 0,0 0,10"),
    ("Д", "0,10 0,8 2,8 3,0 7,0 7,8 9,8 9,10;0,8 9,8"),
    ("Е", "8,0 0,0 0,10 8,10;0,5 6,5"),
    ("Ё", "8,0 0,0 0,10 8,10;0,5 6,5;2,-2 2,-2;6,-2 6,-2"),
    ("Ж", "0,0 4,5 0,10;4,0 4,10;8,0 4,5 8,10"),
    ("З", "8,1 5,0 2,0 0,2 2,4 6,6 8,8 6,10 2,10 0,9"),
    ("И", "0,0 0,10 8,0 8,10"),
    ("Й", "0,0 0,10 8,0 8,10;2,-3 4,-1 6,-3"),
    ("К", "0,0 0,10;8,0 0,5 8,10"),
    ("Л", "0,10 3,0 8,0 8,10"),
    ("М", "0,10 0,0 4,6 8,0 8,10"),
    ("Н", "0,0 0,10;8,0 8,10;0,5 8,5"),
    ("О", "2,0 6,0 8,2 8,8 6,10 2,10 0,8 0,2 2,0"),
    ("П", "0,10 0,0 8,0 8,10"),
    ("Р", "0,10 0,0 5,0 8,2 8,4 5,5 0,5"),
    ("С", "8,1 5,0 2,1 0,4 0,7 2,10 6,10 8,9"),
    ("Т", "0,0 8,0;4,0 4,10"),
    ("У", "0,0 4,6;8,0 2,10"),
    ("Ф", "4,0 4,10;4,2 0,3 0,7 4,8 8,7 8,3 4,2"),
    ("Х", "0,0 8,10;8,0 0,10"),
    ("Ц", "0,0 0,8 7,8 7,0;7,8 9,8 9,10"),
    ("Ч", "0,0 0,5 8,5;8,0 8,10"),
    ("Ш", "0,0 0,10 8,10 8,0;4,0 4,10"),
    ("Щ", "0,0 0,8 8,8 8,0;4,0 4,8;8,8 10,8 10,10"),
    ("Ъ", "0,0 3,0 3,10 7,10 9,8 7,5 3,5"),
    ("Ы", "0,0 0,10 4,10 6,8 4,5 0,5;9,0 9,10"),
    ("Ь", "0,0 0,10 6,10 8,8 6,5 0,5"),
    ("Э", "0,1 4,0 8,3 8,7 4,10 0,9;3,5 8,5"),
    ("Ю", "0,0 0,10;0,5 3,5;5,0 8,2 8,8 5,10 3,8 3,2 5,0"),
    ("Я", "8,10 8,0 3,0 0,2 0,4 3,5 8,5;4,5 0,10"),
];

const GREEK: [(&str, &str); 24] = [
    ("Α", "0,10 4,0 8,10;2,6 6,6"),
    ("Β", "0,10 0,0 5,0 8,2 5,5 0,5;5,5 8,7 6,10 0,10"),
    ("Γ", "8,0 0,0 0,10"),
    ("Δ", "0,10 4,0 8,10 0,10"),
    ("Ε", "8,0 0,0 0,10 8,10;0,5 6,5"),
    ("Ζ", "0,0 8,0 0,10 8,10"),
    ("Η", "0,0 0,10;8,0 8,10;0,5 8,5"),
    ("Θ", "2,0 6,0 8,2 8,8 6,10 2,10 0,8 0,2 2,0;2,5 6,5"),
    ("Ι", "0,0 8,0;4,0 4,10;0,10 8,10"),
    ("Κ", "0,0 0,10;8,0 0,5 8,10"),
    ("Λ", "0,10 4,0 8,10"),
    ("Μ", "0,10 0,0 4,6 8,0 8,10"),
    ("Ν", "0,10 0,0 8,10 8,0"),
    ("Ξ", "0,0 8,0;1,5 7,5;0,10 8,10"),
    ("Ο", "2,0 6,0 8,2 8,8 6,10 2,10 0,8 0,2 2,0"),
    ("Π", "0,10 0,0 8,0 8,10"),
    ("Ρ", "0,10 0,0 5,0 8,2 8,4 5,5 0,5"),
    ("Σ", "8,0 0,0 5,5 0,10 8,10"),
    ("Τ", "0,0 8,0;4,0 4,10"),
    ("Υ", "0,0 4,5 8,0;4,5 4,10"),
    ("Φ", "4,0 4,10;4,2 0,3 0,7 4,8 8,7 8,3 4,2"),
    ("Χ", "0,0 8,10;8,0 0,10"),
    ("Ψ", "0,0 0,5 4,7 8,5 8,0;4,0 4,10"),
    ("Ω", "0,10 2,10 0,6 1,2 4,0 7,2 8,6 6,10 8,10"),
];

fn prototype(s: &str) -> Vec<Vec<Point>> {
    s.split(';')
        .map(|stroke| {
            stroke
                .split_whitespace()
                .map(|pair| {
                    let (x, y) = pair.split_once(',').unwrap();
                    Point {
                        x: x.parse().unwrap(),
                        y: y.parse().unwrap(),
                    }
                })
                .collect()
        })
        .collect()
}

/// Return ranked heuristic candidates, not calibrated probabilities.
/// The caller must ask the user to confirm; unknown ink stays untouched.
pub fn recognize_digit(strokes: &[Vec<Point>]) -> Vec<Candidate> {
    recognize_glyph(strokes, 0)
}

/// Language selection avoids confusing visually identical alphabets.
pub fn recognize_glyph(strokes: &[Vec<Point>], alphabet: u32) -> Vec<Candidate> {
    let Some(input) = raster(strokes) else {
        return Vec::new();
    };
    let templates: &[(&str, &str)] = match alphabet {
        0 => &DIGITS,
        1 => &LATIN,
        2 => &CYRILLIC,
        3 => &GREEK,
        _ => return Vec::new(),
    };
    let mut results: Vec<_> = templates
        .iter()
        .filter_map(|(label, pattern)| {
            let reference = raster(&prototype(pattern))?;
            let score = distance(&input, &reference);
            (score <= 2.4).then(|| Candidate {
                label: (*label).into(),
                score,
            })
        })
        .collect();
    results.sort_by(|a, b| a.score.total_cmp(&b.score));
    results.truncate(3);
    results
}

/// Normalized feature descriptor, not raw coordinates. Personal samples use
/// the same raster and distance as the built-in classifier.
pub fn descriptor(strokes: &[Vec<Point>]) -> Option<[u8; 32]> {
    let grid = raster(strokes)?;
    let mut bytes = [0; 32];
    for (i, bit) in grid.iter().enumerate() {
        if *bit {
            bytes[i / 8] |= 1 << (i % 8);
        }
    }
    Some(bytes)
}

pub fn descriptor_distance(a: &[u8; 32], b: &[u8; 32]) -> f64 {
    let unpack = |bytes: &[u8; 32]| std::array::from_fn(|i| bytes[i / 8] & (1 << (i % 8)) != 0);
    distance(&unpack(a), &unpack(b))
}

#[derive(Clone, Copy)]
struct Bounds {
    left: f64,
    right: f64,
    top: f64,
    bottom: f64,
}

impl Bounds {
    fn from_stroke(stroke: &[Point]) -> Option<Self> {
        let p = stroke.first()?;
        let mut b = Self {
            left: p.x,
            right: p.x,
            top: p.y,
            bottom: p.y,
        };
        for p in stroke {
            if !p.x.is_finite() || !p.y.is_finite() || p.x.abs() > 1e6 || p.y.abs() > 1e6 {
                return None;
            }
            b.left = b.left.min(p.x);
            b.right = b.right.max(p.x);
            b.top = b.top.min(p.y);
            b.bottom = b.bottom.max(p.y);
        }
        Some(b)
    }

    fn merge(self, b: Self) -> Self {
        Self {
            left: self.left.min(b.left),
            right: self.right.max(b.right),
            top: self.top.min(b.top),
            bottom: self.bottom.max(b.bottom),
        }
    }

    fn height(self) -> f64 {
        self.bottom - self.top
    }
}

/// Spatial grouping, conservative for isolated print and touching strokes.
/// Each group contains original stroke indices; no source ink is mutated.
pub fn segment(strokes: &[Vec<Point>]) -> Option<Vec<Vec<Vec<usize>>>> {
    segment_with_gap(strokes, 0.08)
}

/// Keep inter-letter gaps within a word, retaining larger spaces and new lines.
pub fn segment_words(strokes: &[Vec<Point>]) -> Option<Vec<Vec<Vec<usize>>>> {
    segment_with_gap(strokes, 0.55)
}

fn segment_with_gap(strokes: &[Vec<Point>], gap: f64) -> Option<Vec<Vec<Vec<usize>>>> {
    if strokes.is_empty()
        || strokes.len() > MAX_DOCUMENT_STROKES
        || strokes.iter().map(Vec::len).sum::<usize>() > MAX_INPUT
    {
        return None;
    }
    let bounds: Vec<_> = strokes
        .iter()
        .map(|s| Bounds::from_stroke(s))
        .collect::<Option<_>>()?;
    let mut heights: Vec<_> = bounds
        .iter()
        .map(|b| b.height())
        .filter(|h| *h > 1.)
        .collect();
    heights.sort_by(f64::total_cmp);
    let height = heights
        .get(heights.len() / 2)
        .copied()
        .unwrap_or(12.)
        .max(8.);
    let mut order: Vec<_> = (0..strokes.len()).collect();
    order.sort_by(|&a, &b| bounds[a].top.total_cmp(&bounds[b].top));
    let mut lines: Vec<(Bounds, Vec<usize>)> = Vec::new();
    for i in order {
        let b = bounds[i];
        if let Some((line, ids)) = lines.iter_mut().find(|(line, _)| {
            b.top <= line.bottom + height * 0.3 && b.bottom >= line.top - height * 0.3
        }) {
            *line = line.merge(b);
            ids.push(i);
        } else {
            lines.push((b, vec![i]));
        }
    }
    let mut result = Vec::new();
    for (_, mut ids) in lines {
        ids.sort_by(|&a, &b| bounds[a].left.total_cmp(&bounds[b].left));
        let mut groups: Vec<(Bounds, Vec<usize>)> = Vec::new();
        for i in ids {
            let b = bounds[i];
            if let Some((previous, group)) = groups
                .last_mut()
                .filter(|(previous, _)| b.left <= previous.right + height * gap)
            {
                *previous = previous.merge(b);
                group.push(i);
            } else {
                groups.push((b, vec![i]));
            }
        }
        result.push(groups.into_iter().map(|(_, ids)| ids).collect());
    }
    Some(result)
}

/// Bounded sequence decoder for connected left-to-right ink.
/// Geometry remains the evidence; dictionary costs only rank plausible paths.
/// Not a trained neural handwriting model.
pub mod sequence;

/// Estimate an idle window from the writer's recent inter-stroke pauses.
/// A lone stroke has no cadence evidence. Keep enough time for dots and bars.
pub fn completion_delay(gap_ms: u32, previous_ms: u32, letters: bool) -> u32 {
    let floor = if letters { 1100 } else { 750 };
    let initial = if letters { 1700 } else { 1400 };
    if gap_ms == 0 || gap_ms > 3000 {
        return initial;
    }
    let previous = if previous_ms == 0 {
        initial
    } else {
        previous_ms.clamp(floor, 3000)
    };
    let target = (gap_ms * 2 + 300).clamp(floor, 3000);
    ((previous + target) / 2).max(gap_ms + 250).min(3000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cadence_is_bounded_and_resets() {
        assert_eq!(completion_delay(0, 0, false), 1400);
        assert!(completion_delay(100, 1400, false) < 1400);
        assert!(completion_delay(900, 1400, true) > 1400);
        assert_eq!(completion_delay(u32::MAX, 1400, true), 1700);
        assert_eq!(completion_delay(3000, 0, true), 3000);
    }

    #[test]
    fn exact_templates_survive_translation_and_scale() {
        for (label, pattern) in DIGITS {
            let mut strokes = prototype(pattern);
            for p in strokes.iter_mut().flatten() {
                p.x = p.x * 7. + 200.;
                p.y = p.y * 7. + 100.;
            }
            assert_eq!(recognize_digit(&strokes)[0].label, label);
        }
    }

    #[test]
    fn malformed_and_empty_inputs_are_rejected() {
        assert!(recognize_digit(&[]).is_empty());
        assert!(recognize_digit(&[vec![Point { x: f64::NAN, y: 1. }]]).is_empty());
        assert!(recognize_digit(&[vec![Point { x: 1., y: 1. }; 2]]).is_empty());
    }
}
