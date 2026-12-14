//! Bounded Unicode text operations, owned by the canonical document.
use crate::protocol::CodecError;
use crate::Point;

pub const MAX_TEXT_BYTES: usize = 8192;
pub const MAX_TEXT_OPERATIONS: usize = 4096;

#[derive(Clone, Debug, PartialEq)]
pub struct InkStyle {
    pub rgba: [u8; 4],
    pub width: f64,
    /// Original projected pen diameter, in canonical page units.
    pub pen_width: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TextEdit {
    pub ink: Option<InkStyle>,
    pub id: u128,
    pub object: u128,
    pub page: u128,
    pub clock: u64,
    pub visible: bool,
    pub origin: Point,
    pub size: f64,
    pub text: String,
}

impl TextEdit {
    pub fn valid(&self) -> bool {
        self.id != 0
            && self.object != 0
            && self.page != 0
            && self.clock != 0
            && self.origin.x.is_finite()
            && self.origin.y.is_finite()
            && self.origin.x.abs() <= 1e6
            && self.origin.y.abs() <= 1e6
            && (8. ..=1600.).contains(&self.size)
            && self.ink.as_ref().is_none_or(|s| {
                s.rgba[3] != 0
                    && (0. ..=2e6).contains(&s.width)
                    && !s.width.is_sign_negative()
                    && s.pen_width.is_none_or(|w| (0.1..=100.0).contains(&w))
                    && (s.width == 0. || !self.text.contains('\n'))
            })
            && self.text.len() <= MAX_TEXT_BYTES
            && self.text.lines().count() <= 128
            && (!self.visible || !self.text.trim().is_empty())
            && !self.text.chars().any(|c| c.is_control() && c != '\n')
    }
}

// Fixed padded length modulo 16 = 15, distinct from legacy journal records.
pub(crate) const RECORD_SIZE: usize = 8319;

// First byte after the maximum UTF-8 payload. Legacy records have zero padding.
const STYLE: usize = 85 + MAX_TEXT_BYTES;

pub(crate) fn encode(edit: &TextEdit) -> Result<Vec<u8>, CodecError> {
    if !edit.valid() {
        return Err(CodecError::InvalidRecord);
    }
    let mut b = vec![0; RECORD_SIZE];
    b[..16].copy_from_slice(&edit.id.to_le_bytes());
    b[16..32].copy_from_slice(&edit.object.to_le_bytes());
    b[32..48].copy_from_slice(&edit.page.to_le_bytes());
    b[48..56].copy_from_slice(&edit.clock.to_le_bytes());
    b[56] = u8::from(edit.visible);
    b[57..65].copy_from_slice(&edit.origin.x.to_le_bytes());
    b[65..73].copy_from_slice(&edit.origin.y.to_le_bytes());
    b[73..81].copy_from_slice(&edit.size.to_le_bytes());
    b[81..85].copy_from_slice(&(edit.text.len() as u32).to_le_bytes());
    b[85..85 + edit.text.len()].copy_from_slice(edit.text.as_bytes());
    if let Some(style) = &edit.ink {
        b[STYLE] = if style.pen_width.is_some() { 2 } else { 1 };
        b[STYLE + 1..STYLE + 5].copy_from_slice(&style.rgba);
        b[STYLE + 5..STYLE + 13].copy_from_slice(&style.width.to_le_bytes());
        if let Some(width) = style.pen_width {
            b[STYLE + 13..STYLE + 21].copy_from_slice(&width.to_le_bytes());
        }
    }
    Ok(b)
}

pub(crate) fn decode(b: &[u8]) -> Result<TextEdit, CodecError> {
    if b.len() != RECORD_SIZE || b[56] > 1 {
        return Err(CodecError::InvalidRecord);
    }
    let len = u32::from_le_bytes(b[81..85].try_into().unwrap()) as usize;
    if len > MAX_TEXT_BYTES || b[85 + len..STYLE].iter().any(|v| *v != 0) {
        return Err(CodecError::InvalidRecord);
    }
    let ink = match b[STYLE] {
        0 if b[STYLE..].iter().all(|v| *v == 0) => None,
        1 if b[STYLE + 13..].iter().all(|v| *v == 0) => Some(InkStyle {
            rgba: b[STYLE + 1..STYLE + 5].try_into().unwrap(),
            width: f64::from_le_bytes(b[STYLE + 5..STYLE + 13].try_into().unwrap()),
            pen_width: None,
        }),
        2 if b[STYLE + 21..].iter().all(|v| *v == 0) => Some(InkStyle {
            rgba: b[STYLE + 1..STYLE + 5].try_into().unwrap(),
            width: f64::from_le_bytes(b[STYLE + 5..STYLE + 13].try_into().unwrap()),
            pen_width: Some(f64::from_le_bytes(
                b[STYLE + 13..STYLE + 21].try_into().unwrap(),
            )),
        }),
        _ => return Err(CodecError::InvalidRecord),
    };
    let edit = TextEdit {
        ink,
        id: u128::from_le_bytes(b[..16].try_into().unwrap()),
        object: u128::from_le_bytes(b[16..32].try_into().unwrap()),
        page: u128::from_le_bytes(b[32..48].try_into().unwrap()),
        clock: u64::from_le_bytes(b[48..56].try_into().unwrap()),
        visible: b[56] == 1,
        origin: Point {
            x: f64::from_le_bytes(b[57..65].try_into().unwrap()),
            y: f64::from_le_bytes(b[65..73].try_into().unwrap()),
        },
        size: f64::from_le_bytes(b[73..81].try_into().unwrap()),
        text: std::str::from_utf8(&b[85..85 + len])
            .map_err(|_| CodecError::InvalidRecord)?
            .into(),
    };
    if !edit.valid() {
        return Err(CodecError::InvalidRecord);
    }
    Ok(edit)
}
