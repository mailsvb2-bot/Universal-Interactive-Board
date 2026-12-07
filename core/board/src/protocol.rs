//! Versioned, bounded stroke messages shared by storage and transport.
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
    Stroke { room: u128, stroke: Stroke },
    DurableAck { room: u128, stroke_id: u128 },
}

impl Message {
    pub fn encode(&self) -> Result<Vec<u8>, CodecError> {
        let (kind, room) = match self {
            Self::Stroke { room, .. } => (1, *room),
            Self::DurableAck { room, .. } => (2, *room),
        };
        if room == 0 {
            return Err(CodecError::InvalidMessage);
        }
        let mut bytes = vec![VERSION, kind];
        bytes.extend_from_slice(&room.to_le_bytes());
        match self {
            Self::Stroke { stroke, .. } => {
                if stroke.id == 0 || stroke.points.is_empty() || stroke.points.len() > MAX_POINTS {
                    return Err(CodecError::InvalidRecord);
                }
                bytes.extend_from_slice(&encode(stroke));
            }
            Self::DurableAck { stroke_id, .. } => {
                if *stroke_id == 0 {
                    return Err(CodecError::InvalidMessage);
                }
                bytes.extend_from_slice(&stroke_id.to_le_bytes());
            }
        }
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, CodecError> {
        if bytes.len() < PREFIX || bytes.len() > PREFIX + MAX_RECORD {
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
            1 => {
                let stroke = decode(payload)?;
                if stroke.id == 0 {
                    return Err(CodecError::InvalidRecord);
                }
                Ok(Self::Stroke { room, stroke })
            }
            2 if payload.len() == 16 => {
                let stroke_id = u128::from_le_bytes(payload.try_into().unwrap());
                if stroke_id == 0 {
                    return Err(CodecError::InvalidMessage);
                }
                Ok(Self::DurableAck { room, stroke_id })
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

