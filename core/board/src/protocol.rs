//! Versioned, bounded stroke messages shared by storage and transport.
use crate::edit::Edit;
use crate::pages::PageEdit;
use crate::{Point, Stroke, MAX_POINTS};

pub(crate) const HEADER: usize = 32;
pub(crate) const MAX_RECORD: usize = HEADER + MAX_POINTS * 16;
const VERSION: u8 = 1;
const PREFIX: usize = 18;

#[derive(Debug, PartialEq, Eq)]
pub enum CodecError {
    InvalidRecord,
    InvalidMessage,
    UnsupportedVersion,
}

#[derive(Debug, PartialEq)]
pub enum Message {
    InkReplacement {
        room: u128,
        texts: Vec<crate::text::TextEdit>,
        hides: Vec<Edit>,
    },
    Text {
        room: u128,
        edit: crate::text::TextEdit,
    },
    PageBegin {
        room: u128,
        page: u128,
        stroke: Stroke,
    },
    PageStroke {
        room: u128,
        page: u128,
        stroke: Stroke,
    },
    Page {
        room: u128,
        edit: PageEdit,
    },
    Edit {
        room: u128,
        edit: Edit,
    },
    Stroke {
        room: u128,
        stroke: Stroke,
    },
    DurableAck {
        room: u128,
        stroke_id: u128,
    },
    Begin {
        room: u128,
        stroke: Stroke,
    },
    Update {
        room: u128,
        stroke_id: u128,
        sequence: u32,
        points: Vec<Point>,
    },
    Cancel {
        room: u128,
        stroke_id: u128,
    },
}

impl Message {
    pub fn encode(&self) -> Result<Vec<u8>, CodecError> {
        let (kind, room) = match self {
            Self::InkReplacement { room, .. } => (11, *room),
            Self::Text { room, .. } => (10, *room),
            Self::PageBegin { room, .. } => (9, *room),
            Self::PageStroke { room, .. } => (8, *room),
            Self::Page { room, .. } => (7, *room),
            Self::Edit { room, .. } => (6, *room),
            Self::Stroke { room, .. } => (1, *room),
            Self::DurableAck { room, .. } => (2, *room),
            Self::Begin { room, .. } => (3, *room),
            Self::Update { room, .. } => (4, *room),
            Self::Cancel { room, .. } => (5, *room),
        };
        if room == 0 {
            return Err(CodecError::InvalidMessage);
        }
        let mut bytes = vec![VERSION, kind];
        bytes.extend_from_slice(&room.to_le_bytes());
        match self {
            Self::PageStroke { page, stroke, .. } | Self::PageBegin { page, stroke, .. } => {
                if *page == 0
                    || stroke.id == 0
                    || stroke.points.is_empty()
                    || stroke.points.len() > MAX_POINTS
                    || (matches!(self, Self::PageBegin { .. }) && stroke.points.len() != 1)
                {
                    return Err(CodecError::InvalidRecord);
                }
                bytes.extend_from_slice(&encode(stroke));
                bytes.extend_from_slice(&page.to_le_bytes());
            }
            Self::InkReplacement { texts, hides, .. } => {
                bytes.extend_from_slice(&encode_replacement(texts, hides)?);
            }
            Self::Text { edit, .. } => bytes.extend_from_slice(&crate::text::encode(edit)?),
            Self::Page { edit, .. } => bytes.extend_from_slice(&encode_page(edit)?),
            Self::Edit { edit, .. } => bytes.extend_from_slice(&encode_edit(*edit)?),
            Self::Stroke { stroke, .. } | Self::Begin { stroke, .. } => {
                if stroke.id == 0 || stroke.points.is_empty() || stroke.points.len() > MAX_POINTS {
                    return Err(CodecError::InvalidRecord);
                }
                if matches!(self, Self::Begin { .. }) && stroke.points.len() != 1 {
                    return Err(CodecError::InvalidRecord);
                }
                bytes.extend_from_slice(&encode(stroke));
            }
            Self::DurableAck { stroke_id, .. } | Self::Cancel { stroke_id, .. } => {
                if *stroke_id == 0 {
                    return Err(CodecError::InvalidMessage);
                }
                bytes.extend_from_slice(&stroke_id.to_le_bytes());
            }
            Self::Update {
                stroke_id,
                sequence,
                points,
                ..
            } => {
                if *stroke_id == 0 || *sequence == 0 || points.is_empty() || points.len() > 128 {
                    return Err(CodecError::InvalidMessage);
                }
                bytes.extend_from_slice(&stroke_id.to_le_bytes());
                bytes.extend_from_slice(&sequence.to_le_bytes());
                for point in points {
                    bytes.extend_from_slice(&point.x.to_le_bytes());
                    bytes.extend_from_slice(&point.y.to_le_bytes());
                }
            }
        }
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, CodecError> {
        if bytes.len() < PREFIX || bytes.len() > PREFIX + MAX_RECORD + 16 {
            return Err(CodecError::InvalidMessage);
        }
        if bytes[0] != VERSION {
            return Err(CodecError::UnsupportedVersion);
        }
        let room = u128::from_le_bytes(bytes[2..PREFIX].try_into().unwrap());
        if room == 0 {
            return Err(CodecError::InvalidMessage);
        }
        let payload = &bytes[PREFIX..];
        match bytes[1] {
            11 => {
                let (texts, hides) = decode_replacement(payload)?;
                Ok(Self::InkReplacement { room, texts, hides })
            }
            10 => Ok(Self::Text {
                room,
                edit: crate::text::decode(payload)?,
            }),
            8 | 9 if payload.len() >= HEADER + 32 => {
                let split = payload.len() - 16;
                let page = u128::from_le_bytes(payload[split..].try_into().unwrap());
                let stroke = decode(&payload[..split])?;
                if page == 0 || stroke.id == 0 {
                    return Err(CodecError::InvalidRecord);
                }
                if bytes[1] == 9 {
                    if stroke.points.len() != 1 {
                        return Err(CodecError::InvalidRecord);
                    }
                    Ok(Self::PageBegin { room, page, stroke })
                } else {
                    Ok(Self::PageStroke { room, page, stroke })
                }
            }
            7 => Ok(Self::Page {
                room,
                edit: decode_page(payload)?,
            }),
            6 => Ok(Self::Edit {
                room,
                edit: decode_edit(payload)?,
            }),
            1 | 3 => {
                let stroke = decode(payload)?;
                if stroke.id == 0 {
                    return Err(CodecError::InvalidRecord);
                }
                if bytes[1] == 3 {
                    if stroke.points.len() != 1 {
                        return Err(CodecError::InvalidRecord);
                    }
                    Ok(Self::Begin { room, stroke })
                } else {
                    Ok(Self::Stroke { room, stroke })
                }
            }
            2 | 5 if payload.len() == 16 => {
                let stroke_id = u128::from_le_bytes(payload.try_into().unwrap());
                if stroke_id == 0 {
                    return Err(CodecError::InvalidMessage);
                }
                if bytes[1] == 5 {
                    Ok(Self::Cancel { room, stroke_id })
                } else {
                    Ok(Self::DurableAck { room, stroke_id })
                }
            }
            4 if payload.len() >= 36 && payload.len() <= 20 + 128 * 16 => {
                let stroke_id = u128::from_le_bytes(payload[..16].try_into().unwrap());
                let sequence = u32::from_le_bytes(payload[16..20].try_into().unwrap());
                let (pairs, rest) = payload[20..].as_chunks::<16>();
                if stroke_id == 0 || sequence == 0 || !rest.is_empty() {
                    return Err(CodecError::InvalidMessage);
                }
                let points = pairs
                    .iter()
                    .map(|pair| Point {
                        x: f64::from_le_bytes(pair[..8].try_into().unwrap()),
                        y: f64::from_le_bytes(pair[8..].try_into().unwrap()),
                    })
                    .collect();
                Ok(Self::Update {
                    room,
                    stroke_id,
                    sequence,
                    points,
                })
            }
            _ => Err(CodecError::InvalidMessage),
        }
    }
}

pub(crate) fn encode(stroke: &Stroke) -> Vec<u8> {
    let mut data = Vec::with_capacity(HEADER + stroke.points.len() * 16);
    data.extend_from_slice(&stroke.id.to_le_bytes());
    data.extend_from_slice(&stroke.rgba);
    data.extend_from_slice(&stroke.width.to_le_bytes());
    data.extend_from_slice(&(stroke.points.len() as u32).to_le_bytes());
    for point in &stroke.points {
        data.extend_from_slice(&point.x.to_le_bytes());
        data.extend_from_slice(&point.y.to_le_bytes());
    }
    data
}

pub(crate) fn decode(data: &[u8]) -> Result<Stroke, CodecError> {
    if data.len() < HEADER {
        return Err(CodecError::InvalidRecord);
    }
    let count = u32::from_le_bytes(data[28..32].try_into().unwrap()) as usize;
    if count == 0 || count > MAX_POINTS || data.len() != HEADER + count * 16 {
        return Err(CodecError::InvalidRecord);
    }
    let points = data[HEADER..]
        .as_chunks::<16>()
        .0
        .iter()
        .map(|pair| Point {
            x: f64::from_le_bytes(pair[..8].try_into().unwrap()),
            y: f64::from_le_bytes(pair[8..].try_into().unwrap()),
        })
        .collect();
    Ok(Stroke {
        id: u128::from_le_bytes(data[..16].try_into().unwrap()),
        rgba: data[16..20].try_into().unwrap(),
        width: f64::from_le_bytes(data[20..28].try_into().unwrap()),
        points,
    })
}

pub(crate) fn encode_edit(edit: Edit) -> Result<Vec<u8>, CodecError> {
    if !edit.valid() {
        return Err(CodecError::InvalidRecord);
    }
    let mut b = Vec::with_capacity(114);
    b.extend_from_slice(&edit.id.to_le_bytes());
    b.extend_from_slice(&edit.target.to_le_bytes());
    b.extend_from_slice(&edit.clock.to_le_bytes());
    b.push(u8::from(edit.visible));
    b.extend_from_slice(&edit.translation.x.to_le_bytes());
    b.extend_from_slice(&edit.translation.y.to_le_bytes());
    if edit.scale != 1.
        || edit.rotation != 0.
        || edit.layer != 0
        || edit.mask != crate::edit::PROPERTIES
        || edit.author != 0
    {
        b.extend_from_slice(&edit.scale.to_le_bytes());
        b.extend_from_slice(&edit.rotation.to_le_bytes());
        b.extend_from_slice(&edit.layer.to_le_bytes());
    }
    if edit.mask != crate::edit::PROPERTIES || edit.author != 0 {
        b.push(edit.mask);
        b.extend_from_slice(&edit.segment.to_le_bytes());
    }
    if edit.author != 0 {
        b.extend_from_slice(&edit.author.to_le_bytes());
        b.extend_from_slice(&edit.parent.to_le_bytes());
    }
    Ok(b)
}
pub(crate) fn decode_edit(b: &[u8]) -> Result<Edit, CodecError> {
    if !matches!(b.len(), 57 | 77 | 82 | 114) || b[40] > 1 {
        return Err(CodecError::InvalidRecord);
    }
    let edit = Edit {
        id: u128::from_le_bytes(b[..16].try_into().unwrap()),
        target: u128::from_le_bytes(b[16..32].try_into().unwrap()),
        clock: u64::from_le_bytes(b[32..40].try_into().unwrap()),
        visible: b[40] == 1,
        author: if b.len() == 114 {
            u128::from_le_bytes(b[82..98].try_into().unwrap())
        } else {
            0
        },
        parent: if b.len() == 114 {
            u128::from_le_bytes(b[98..114].try_into().unwrap())
        } else {
            0
        },
        mask: if b.len() >= 82 {
            b[77]
        } else {
            crate::edit::PROPERTIES
        },
        segment: if b.len() >= 82 {
            u32::from_le_bytes(b[78..82].try_into().unwrap())
        } else {
            0
        },
        scale: if b.len() >= 77 {
            f64::from_le_bytes(b[57..65].try_into().unwrap())
        } else {
            1.
        },
        rotation: if b.len() >= 77 {
            f64::from_le_bytes(b[65..73].try_into().unwrap())
        } else {
            0.
        },
        layer: if b.len() >= 77 {
            i32::from_le_bytes(b[73..77].try_into().unwrap())
        } else {
            0
        },
        translation: Point {
            x: f64::from_le_bytes(b[41..49].try_into().unwrap()),
            y: f64::from_le_bytes(b[49..57].try_into().unwrap()),
        },
    };
    if !edit.valid() {
        return Err(CodecError::InvalidRecord);
    }
    Ok(edit)
}

pub(crate) fn encode_page(edit: &PageEdit) -> Result<Vec<u8>, CodecError> {
    if !edit.valid() {
        return Err(CodecError::InvalidRecord);
    }
    // Fixed 257-byte record cannot collide with legacy stroke/edit lengths.
    let mut bytes = vec![0; 257];
    bytes[..16].copy_from_slice(&edit.id.to_le_bytes());
    bytes[16..32].copy_from_slice(&edit.page.to_le_bytes());
    bytes[32..40].copy_from_slice(&edit.clock.to_le_bytes());
    bytes[40] = u8::from(edit.visible);
    bytes[41..45].copy_from_slice(&edit.order.to_le_bytes());
    bytes[45] = edit.name.len() as u8;
    bytes[46..46 + edit.name.len()].copy_from_slice(edit.name.as_bytes());
    Ok(bytes)
}

pub(crate) fn decode_page(bytes: &[u8]) -> Result<PageEdit, CodecError> {
    if bytes.len() != 257 || bytes[40] > 1 {
        return Err(CodecError::InvalidRecord);
    }
    let end = 46 + usize::from(bytes[45]);
    if end > bytes.len() || bytes[end..].iter().any(|byte| *byte != 0) {
        return Err(CodecError::InvalidRecord);
    }
    let edit = PageEdit {
        id: u128::from_le_bytes(bytes[..16].try_into().unwrap()),
        page: u128::from_le_bytes(bytes[16..32].try_into().unwrap()),
        clock: u64::from_le_bytes(bytes[32..40].try_into().unwrap()),
        visible: bytes[40] == 1,
        order: i32::from_le_bytes(bytes[41..45].try_into().unwrap()),
        name: std::str::from_utf8(&bytes[46..end])
            .map_err(|_| CodecError::InvalidRecord)?
            .into(),
    };
    if !edit.valid() {
        return Err(CodecError::InvalidRecord);
    }
    Ok(edit)
}

pub(crate) type Replacement = (Vec<crate::text::TextEdit>, Vec<Edit>);

// Tagged and padded to a length distinct from every legacy journal record.
pub(crate) fn encode_replacement(
    texts: &[crate::text::TextEdit],
    hides: &[Edit],
) -> Result<Vec<u8>, CodecError> {
    if texts.is_empty() || texts.len() > 128 || hides.is_empty() || hides.len() > 512 {
        return Err(CodecError::InvalidRecord);
    }
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&texts[0].id.to_le_bytes());
    bytes.extend_from_slice(b"UIBRPL01");
    bytes.extend_from_slice(&(texts.len() as u16).to_le_bytes());
    bytes.extend_from_slice(&(hides.len() as u16).to_le_bytes());
    for text in texts {
        bytes.extend_from_slice(&crate::text::encode(text)?);
    }
    for &hide in hides {
        let encoded = encode_edit(hide)?;
        bytes.push(encoded.len() as u8);
        bytes.extend_from_slice(&encoded);
    }
    let padding = (21 - bytes.len() % 16) % 16;
    bytes.resize(bytes.len() + padding, 0);
    if bytes.len() > MAX_RECORD {
        return Err(CodecError::InvalidRecord);
    }
    Ok(bytes)
}

pub(crate) fn decode_replacement(bytes: &[u8]) -> Result<Replacement, CodecError> {
    if bytes.len() < 28
        || bytes.len() > MAX_RECORD
        || bytes.len() % 16 != 5
        || &bytes[16..24] != b"UIBRPL01"
    {
        return Err(CodecError::InvalidRecord);
    }
    let count = u16::from_le_bytes(bytes[24..26].try_into().unwrap()) as usize;
    let hides_count = u16::from_le_bytes(bytes[26..28].try_into().unwrap()) as usize;
    if !(1..=128).contains(&count) || !(1..=512).contains(&hides_count) {
        return Err(CodecError::InvalidRecord);
    }
    let mut rest = &bytes[28..];
    let mut texts = Vec::with_capacity(count);
    let mut hides = Vec::with_capacity(hides_count);
    for _ in 0..count {
        let (record, tail) = rest
            .split_at_checked(crate::text::RECORD_SIZE)
            .ok_or(CodecError::InvalidRecord)?;
        texts.push(crate::text::decode(record)?);
        rest = tail;
    }
    for _ in 0..hides_count {
        let (&len, tail) = rest.split_first().ok_or(CodecError::InvalidRecord)?;
        let (record, tail) = tail
            .split_at_checked(usize::from(len))
            .ok_or(CodecError::InvalidRecord)?;
        hides.push(decode_edit(record)?);
        rest = tail;
    }
    if bytes[..16] != texts[0].id.to_le_bytes()
        || rest.len() >= 16
        || rest.iter().any(|&byte| byte != 0)
    {
        return Err(CodecError::InvalidRecord);
    }
    Ok((texts, hides))
}
