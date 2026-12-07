//! Local resource policy. No sensors, network or background tasks are started here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Thermal {
    #[default]
    Unknown,
    Normal,
    Warm,
    Critical,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Profile {
    #[default]
    Balanced,
    UltraLowPower,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Budget {
    pub preview_points: usize,
    pub replay_packets: usize,
    pub replay_bytes: usize,
    pub render_fps: u8,
    pub optional_work: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Governor {
    profile: Profile,
    thermal: Thermal,
}

impl Governor {
    pub fn configure(&mut self, profile: Profile, thermal: Thermal) {
        self.profile = profile;
        self.thermal = thermal;
    }

    pub fn budget(&self) -> Budget {
        match (self.profile, self.thermal) {
            (_, Thermal::Critical) => Budget {
                preview_points: 0,
                replay_packets: 1,
                replay_bytes: 300_000,
                render_fps: 20,
                optional_work: false,
            },
            (Profile::UltraLowPower, _) | (_, Thermal::Warm) => Budget {
                preview_points: 16_384,
                replay_packets: 4,
                replay_bytes: 600_000,
                render_fps: 30,
                optional_work: false,
            },
            _ => Budget {
                preview_points: 100_000,
                replay_packets: 16,
                replay_bytes: 1_200_000,
                render_fps: 60,
                optional_work: self.thermal == Thermal::Normal,
            },
        }
    }
}
