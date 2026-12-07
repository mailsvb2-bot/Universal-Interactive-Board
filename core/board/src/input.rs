use crate::coordinates::Viewport;
use crate::ink::InkProfile;
use crate::input_profile::InputProfile;
#[cfg(not(target_arch = "wasm32"))]
use crate::journal::{JournalError, JournaledBoard};
#[cfg(not(target_arch = "wasm32"))]
use crate::Outcome;
use crate::{Point, Stroke, MAX_POINTS};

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
    #[cfg(not(target_arch = "wasm32"))]
    Document(JournalError),
}

struct ActiveStroke {
    pointer: u64,
    last_time_us: u64,
    viewport: Viewport,
    stroke: Stroke,
    anchor: Point,
    profile: InputProfile,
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
        self.begin_profile(sample, viewport, id, (rgba, width), InputProfile::default())
    }

    pub fn begin_profile(
        &mut self,
        sample: Sample,
        viewport: Viewport,
        id: u128,
        style: ([u8; 4], f64),
        profile: InputProfile,
    ) -> Result<(), InputError> {
        let (rgba, width) = profile.style(style.0, style.1);
        if self.active.is_some() {
            return Err(InputError::Busy);
        }
        if id == 0 || !width.is_finite() || !(0.1..=100.0).contains(&width) {
            return Err(InputError::InvalidSample);
        }
        let point = profile
            .calibration
            .map(viewport, sample.screen, sample.screen)
            .ok_or(InputError::InvalidSample)?;
        self.active = Some(ActiveStroke {
            pointer: sample.pointer,
            last_time_us: sample.time_us,
            viewport,
            anchor: sample.screen,
            profile,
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
            .profile
            .calibration
            .map(active.viewport, active.anchor, sample.screen)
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

    pub fn render_preview(&self) -> Option<Stroke> {
        let active = self.active.as_ref()?;
        let mut stroke = active.stroke.clone();
        active.profile.geometry(&mut stroke);
        Some(stroke)
    }

    pub fn is_shape(&self) -> bool {
        self.active.as_ref().is_some_and(|active| {
            !matches!(
                active.profile.tool,
                crate::input_profile::Tool::Pen | crate::input_profile::Tool::Marker
            )
        })
    }

    /// Prepare a finalized stroke without clearing the active input.
    /// The caller must complete its storage transaction before clearing it.
    pub fn prepare(&self, pointer: u64, profile: InkProfile) -> Result<Stroke, InputError> {
        let active = self.active.as_ref().ok_or(InputError::NoStroke)?;
        if active.pointer != pointer {
            return Err(InputError::WrongPointer);
        }
        let mut stroke = active.stroke.clone();
        InkProfile::new(active.profile.stabilize(profile.strength()))
            .ok_or(InputError::InvalidSample)?
            .finalize(&mut stroke.points);
        active.profile.geometry(&mut stroke);
        Ok(stroke)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn finish(
        &mut self,
        pointer: u64,
        profile: InkProfile,
        board: &mut JournaledBoard,
    ) -> Result<Outcome, InputError> {
        let stroke = self.prepare(pointer, profile)?;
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
