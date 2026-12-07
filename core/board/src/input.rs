use crate::coordinates::Viewport;
use crate::ink::InkProfile;
use crate::journal::{JournalError, JournaledBoard};
use crate::{Outcome, Point, Stroke, MAX_POINTS};

#[derive(Clone, Copy, Debug)]
pub struct Sample {
    pub pointer: u64,
    pub screen: Point,
    pub time_us: u64,
}

#[derive(Debug)]
pub enum InputError {
    Busy,
    NoStroke,
    WrongPointer,
    InvalidSample,
    OutOfOrder,
    Capacity,
    Document(JournalError),
}

struct ActiveStroke {
    pointer: u64,
    last_time_us: u64,
    viewport: Viewport,
    stroke: Stroke,
}

#[derive(Default)]
pub struct InputEngine {
    active: Option<ActiveStroke>,
}

impl InputEngine {
    pub fn begin(
        &mut self,
        sample: Sample,
        viewport: Viewport,
        id: u128,
        rgba: [u8; 4],
        width: f64,
    ) -> Result<(), InputError> {
        if self.active.is_some() {
            return Err(InputError::Busy);
        }
        if id == 0 || !width.is_finite() || !(0.1..=100.0).contains(&width) {
            return Err(InputError::InvalidSample);
        }
        let point = viewport
            .to_world(sample.screen)
            .ok_or(InputError::InvalidSample)?;
        self.active = Some(ActiveStroke {
            pointer: sample.pointer,
            last_time_us: sample.time_us,
            viewport,
            stroke: Stroke {
                id,
                points: vec![point],
                rgba,
                width,
            },
        });
        Ok(())
    }

    pub fn append(&mut self, sample: Sample) -> Result<(), InputError> {
        let active = self.active.as_mut().ok_or(InputError::NoStroke)?;
        if active.pointer != sample.pointer {
            return Err(InputError::WrongPointer);
        }
        if sample.time_us < active.last_time_us {
            return Err(InputError::OutOfOrder);
        }
        let point = active
            .viewport
            .to_world(sample.screen)
            .ok_or(InputError::InvalidSample)?;
        if active.stroke.points.len() >= MAX_POINTS {
            return Err(InputError::Capacity);
        }
        active.stroke.points.push(point);
        active.last_time_us = sample.time_us;
        Ok(())
    }

    pub fn preview(&self) -> Option<&Stroke> {
        self.active.as_ref().map(|active| &active.stroke)
    }

    pub fn finish(
        &mut self,
        pointer: u64,
        profile: InkProfile,
        board: &mut JournaledBoard,
    ) -> Result<Outcome, InputError> {
        let active = self.active.as_ref().ok_or(InputError::NoStroke)?;
        if active.pointer != pointer {
            return Err(InputError::WrongPointer);
        }
        let mut stroke = active.stroke.clone();
        profile.finalize(&mut stroke.points);
        let result = board.commit(stroke).map_err(InputError::Document)?;
        self.active = None;
        Ok(result)
    }

    // Explicit cancellation is distinct from a normal pen-up.
    pub fn cancel(&mut self, pointer: u64) -> Result<Stroke, InputError> {
        let active = self.active.as_ref().ok_or(InputError::NoStroke)?;
        if active.pointer != pointer {
            return Err(InputError::WrongPointer);
        }
        Ok(self.active.take().ok_or(InputError::NoStroke)?.stroke)
    }
}
