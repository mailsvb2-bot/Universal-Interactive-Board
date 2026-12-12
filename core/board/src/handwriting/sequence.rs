//! Bounded spatial lattice and context ranking for connected handwriting.
use super::{recognize_glyph, Bounds, Candidate};
use crate::Point;

const MAX_COLUMNS: usize = 32;
const BEAM: usize = 8;
const MAX_LETTERS: usize = 16;

#[derive(Clone)]
struct Path {
    text: String,
    cost: f64,
    letters: usize,
}

const ENGLISH: &[&str] = &[
    "A", "I", "AM", "AN", "AND", "ARE", "AT", "BE", "BOARD", "BY", "CAN", "DAY", "DO", "FOR",
    "FROM", "GOOD", "HAVE", "HELLO", "HERE", "HOW", "IN", "IS", "IT", "LEARN", "LINE", "MY", "NO",
    "NOT", "OF", "ON", "ONE", "OR", "OUR", "READ", "SEE", "SO", "TEXT", "THAT", "THE", "THIS",
    "TO", "TWO", "WE", "WITH", "WORD", "WORLD", "WRITE", "YES", "YOU", "YOUR",
];
const RUSSIAN: &[&str] = &[
    "А",
    "БЫ",
    "БЫЛ",
    "БЫТЬ",
    "В",
    "ВАМ",
    "ВЫ",
    "ГДЕ",
    "ДА",
    "ДЕНЬ",
    "ДЛЯ",
    "ДО",
    "ДОСКА",
    "ДРУГ",
    "ЕСТЬ",
    "ЗА",
    "И",
    "ИЗ",
    "К",
    "КАК",
    "КОТ",
    "КТО",
    "МЫ",
    "НА",
    "НЕ",
    "НЕТ",
    "НО",
    "О",
    "ОДИН",
    "ОН",
    "ОНА",
    "ОТ",
    "ПРИВЕТ",
    "ПРО",
    "С",
    "СЛОВО",
    "ТАК",
    "ТЕКСТ",
    "ТО",
    "У",
    "УРОК",
    "УЧИТЬ",
    "ХОРОШО",
    "УТРО",
    "ВЕЧЕР",
    "СПАСИБО",
    "КНИГА",
    "КНИГУ",
    "ЗАДАЧА",
    "ЗАДАЧУ",
    "ЗАДАНИЕ",
    "РЕШЕНИЕ",
    "ПРИМЕР",
    "СТРАНИЦА",
    "ТЕМА",
    "КЛАСС",
    "УЧЕНИК",
    "УЧИТЕЛЬ",
    "ОТВЕТ",
    "ВОПРОС",
    "НАПИСАТЬ",
    "ПРОЧИТАТЬ",
    "ЧТО",
    "ЭТО",
    "Я",
];

fn words(alphabet: u32) -> &'static [&'static str] {
    match alphabet {
        1 => ENGLISH,
        2 => RUSSIAN,
        _ => &[],
    }
}

fn prefix_cost(text: &str, alphabet: u32) -> f64 {
    if words(alphabet).iter().any(|w| w.starts_with(text)) {
        0.
    } else {
        0.12
    }
}

fn word_cost(text: &str, alphabet: u32) -> f64 {
    if words(alphabet).contains(&text) {
        -0.25
    } else {
        0.
    }
}

fn transition_cost(previous: &str, next: &str, alphabet: u32) -> f64 {
    let pairs: &[(&str, &str)] = match alphabet {
        1 => &[
            ("HELLO", "WORLD"),
            ("HOW", "ARE"),
            ("ARE", "YOU"),
            ("I", "AM"),
            ("THIS", "IS"),
            ("THE", "BOARD"),
            ("READ", "TEXT"),
            ("GOOD", "MORNING"),
            ("GOOD", "NIGHT"),
            ("THANK", "YOU"),
            ("PLEASE", "WRITE"),
            ("OPEN", "BOOK"),
            ("NEXT", "PAGE"),
            ("FOR", "EXAMPLE"),
            ("IN", "CLASS"),
            ("SOLVE", "PROBLEM"),
            ("NEW", "LESSON"),
        ],
        2 => &[
            ("КАК", "ДЕЛА"),
            ("ЭТО", "ТЕКСТ"),
            ("Я", "УЧУ"),
            ("ДОБРЫЙ", "ДЕНЬ"),
            ("ПРИВЕТ", "МИР"),
            ("ДОБРОЕ", "УТРО"),
            ("ДОБРЫЙ", "ВЕЧЕР"),
            ("СПОКОЙНОЙ", "НОЧИ"),
            ("БОЛЬШОЕ", "СПАСИБО"),
            ("ДО", "СВИДАНИЯ"),
            ("НОВЫЙ", "УРОК"),
            ("НОВАЯ", "ТЕМА"),
            ("СЛЕДУЮЩАЯ", "СТРАНИЦА"),
            ("РЕШИТЬ", "ЗАДАЧУ"),
            ("НА", "ДОСКЕ"),
            ("В", "КЛАССЕ"),
            ("НАПИСАТЬ", "ТЕКСТ"),
            ("ПРОЧИТАТЬ", "КНИГУ"),
            ("ДОМАШНЕЕ", "ЗАДАНИЕ"),
            ("НАЧАЛО", "УРОКА"),
        ],
        _ => &[],
    };
    let previous = previous.to_uppercase();
    let next = next.to_uppercase();
    if pairs.contains(&(previous.as_str(), next.as_str())) {
        -0.3
    } else {
        0.
    }
}

/// Clip ordered polylines, retaining crossing endpoints instead of dropping
/// samples at character boundaries. No mutation of the original journal.
fn clip(strokes: &[Vec<Point>], left: f64, right: f64) -> Vec<Vec<Point>> {
    let mut result = Vec::new();
    for stroke in strokes {
        let mut current = Vec::new();
        if stroke.len() == 1 && (left..=right).contains(&stroke[0].x) {
            result.push(stroke.clone());
        }
        for pair in stroke.windows(2) {
            let a = pair[0];
            let b = pair[1];
            let dx = b.x - a.x;
            let (start, end) = if dx.abs() < 1e-9 {
                if !(left..=right).contains(&a.x) {
                    if !current.is_empty() {
                        result.push(std::mem::take(&mut current));
                    }
                    continue;
                }
                (0., 1.)
            } else {
                let t1 = (left - a.x) / dx;
                let t2 = (right - a.x) / dx;
                (t1.min(t2).max(0.), t1.max(t2).min(1.))
            };
            if start > end {
                if !current.is_empty() {
                    result.push(std::mem::take(&mut current));
                }
                continue;
            }
            let point = |t: f64| Point {
                x: a.x + dx * t,
                y: a.y + (b.y - a.y) * t,
            };
            current.push(point(start));
            current.push(point(end));
            if end < 1. {
                result.push(std::mem::take(&mut current));
            }
        }
        if !current.is_empty() {
            result.push(current);
        }
    }
    result
}

fn insert(paths: &mut Vec<Path>, path: Path) {
    if let Some(old) = paths.iter_mut().find(|p| p.text == path.text) {
        if old.cost <= path.cost {
            return;
        }
        *old = path;
    } else {
        paths.push(path);
    }
    paths.sort_by(|a, b| a.cost.total_cmp(&b.cost));
    paths.truncate(BEAM);
}

/// Return ranked proposals for an isolated connected word. A weak lattice
/// yields no result rather than inventing a word from language context.
pub fn recognize_word(strokes: &[Vec<Point>], alphabet: u32) -> Vec<Candidate> {
    if strokes.is_empty()
        || strokes.len() > 32
        || strokes.iter().map(Vec::len).sum::<usize>() > 2048
        || alphabet > 3
    {
        return Vec::new();
    }
    let Some(bounds) = strokes
        .iter()
        .map(|s| Bounds::from_stroke(s))
        .collect::<Option<Vec<_>>>()
        .and_then(|b| b.into_iter().reduce(Bounds::merge))
    else {
        return Vec::new();
    };
    // Clear whitespace gives stronger boundaries than cuts through glyphs.
    // Use the same candidate beam as connected ink, preserving alternatives.
    let lines = super::segment(strokes).unwrap_or_default();
    let groups = match lines.as_slice() {
        [groups] if (2..=MAX_LETTERS).contains(&groups.len()) => Some(groups),
        _ => None,
    };
    let width = bounds.right - bounds.left;
    let height = bounds.height().max(1.);
    let mut direct = if groups.is_none() {
        recognize_glyph(strokes, alphabet)
    } else {
        Vec::new()
    };
    if groups.is_none() && width < height * 1.15 {
        return direct;
    }
    let columns = groups.map_or_else(
        || ((width / height * 5.).ceil() as usize).clamp(2, MAX_COLUMNS),
        Vec::len,
    );
    let step = width / columns as f64;
    let mut lattice = vec![Vec::<Path>::new(); columns + 1];
    lattice[0].push(Path {
        text: String::new(),
        cost: 0.,
        letters: 0,
    });
    for i in 0..columns {
        let previous = lattice[i].clone();
        if previous.is_empty() {
            continue;
        }
        for (j, destination) in lattice.iter_mut().enumerate().skip(i + 1) {
            let (part, limit, cut_cost) = if let Some(g) = groups {
                if j != i + 1 {
                    break;
                }
                (
                    g[i].iter().map(|&index| strokes[index].clone()).collect(),
                    1.25,
                    0.,
                )
            } else {
                let span = (j - i) as f64 * step / height;
                if span > 1.4 {
                    break;
                }
                if span < 0.18 {
                    continue;
                }
                let part = clip(
                    strokes,
                    bounds.left + i as f64 * step,
                    bounds.left + j as f64 * step,
                );
                (part, 1.45, 0.32)
            };
            let candidates = recognize_glyph(&part, alphabet);
            for old in &previous {
                if old.letters >= MAX_LETTERS {
                    continue;
                }
                for candidate in candidates.iter().filter(|c| c.score <= limit) {
                    let text = format!("{}{}", old.text, candidate.label);
                    let cost = old.cost + candidate.score + cut_cost + prefix_cost(&text, alphabet);
                    insert(
                        destination,
                        Path {
                            text,
                            cost,
                            letters: old.letters + 1,
                        },
                    );
                }
            }
        }
    }
    for path in &lattice[columns] {
        if path.letters < 2 {
            continue;
        }
        let score = path.cost / path.letters as f64 + word_cost(&path.text, alphabet);
        if score <= 1.5 {
            direct.push(Candidate {
                label: path.text.clone(),
                score,
            });
        }
    }
    direct.sort_by(|a, b| a.score.total_cmp(&b.score));
    direct.truncate(3);
    direct
}

/// Rank complete sentence paths; never introduce a word not present in the
/// visual candidates. Unknown tokens remain explicit placeholders.
fn context_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_alphabetic())
        .filter(|word| !word.is_empty())
}

fn phrase_cost(previous: &str, text: &str, alphabet: u32) -> f64 {
    let mut last = context_words(previous).last().unwrap_or("");
    let mut cost: f64 = 0.;
    for word in context_words(text) {
        cost += transition_cost(last, word, alphabet);
        last = word;
    }
    // A weak bounded prior, independent of phrase length.
    // Unknown words remain valid; lexical evidence never creates text.
    let known =
        context_words(text).any(|word| words(alphabet).contains(&word.to_uppercase().as_str()));
    (cost - if known { 0.05 } else { 0. }).max(-0.3)
}

pub fn contextualize(tokens: &[Vec<Candidate>], alphabet: u32) -> Vec<String> {
    if tokens.len() > 128 {
        return Vec::new();
    }
    let mut beam = vec![(Vec::<String>::new(), 0_f64)];
    for token in tokens {
        let mut next = Vec::new();
        let fallback = Candidate {
            label: "?".into(),
            score: 2.,
        };
        let choices = if token.is_empty() {
            std::slice::from_ref(&fallback)
        } else {
            token.as_slice()
        };
        for (prefix, cost) in &beam {
            for c in choices.iter().take(3) {
                if !c.score.is_finite() || c.label.len() > 64 {
                    continue;
                }
                let previous = prefix.last().map_or("", String::as_str);
                let mut path = prefix.clone();
                path.push(c.label.clone());
                next.push((
                    path,
                    cost + c.score + phrase_cost(previous, &c.label, alphabet),
                ));
            }
        }
        next.sort_by(|a, b| a.1.total_cmp(&b.1));
        next.truncate(BEAM);
        beam = next;
    }
    beam.into_iter().next().map_or_else(Vec::new, |p| p.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_never_invents_unobserved_tokens() {
        let candidate = |label: &str, score| Candidate {
            label: label.into(),
            score,
        };
        let tokens = vec![
            vec![candidate("HELLO", 0.1)],
            vec![candidate("WORD", 0.1), candidate("WORLD", 0.2)],
            vec![],
        ];
        assert_eq!(contextualize(&tokens, 1), ["HELLO", "WORLD", "?"]);
    }

    #[test]
    fn context_ranks_whole_phrases_without_changing_text() {
        let tokens = vec![vec![
            Candidate {
                label: "Привет, тир".into(),
                score: 0.1,
            },
            Candidate {
                label: "Привет, мир".into(),
                score: 0.2,
            },
        ]];
        assert_eq!(contextualize(&tokens, 2), ["Привет, мир"]);
        assert_eq!(
            contextualize(&[vec![tokens[0][0].clone()]], 2),
            ["Привет, тир"]
        );
    }

    #[test]
    fn clipping_keeps_boundary_crossings() {
        let ink = vec![vec![Point { x: 0., y: 0. }, Point { x: 10., y: 10. }]];
        let clipped = clip(&ink, 3., 7.);
        assert_eq!(clipped[0][0].x, 3.);
        assert_eq!(clipped[0][1].x, 7.);
    }

    #[test]
    fn rejects_nonfinite_ink() {
        assert!(recognize_word(&[vec![Point { x: f64::NAN, y: 0. }]], 1).is_empty());
    }
}
