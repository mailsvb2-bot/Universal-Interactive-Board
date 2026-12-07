//! Single-use random bearer invitations, issued only by the local room owner.
//! Invitations are secrets: do not log, persist, or transmit outside pinned TLS.
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::collections::BTreeMap;
use uib_board::session::Role;

const MAX_INVITES: usize = 32;
const MAX_TTL_MS: u64 = 120_000;
pub(crate) const TOKEN_LEN: usize = 32;

#[derive(Debug, PartialEq, Eq)]
pub enum PairingError {
    Invalid,
    Capacity,
    Random,
    ClockRegression,
    Denied,
}

pub struct Invitation {
    pub(crate) token: [u8; TOKEN_LEN],
    pub expires_ms: u64,
}

impl Invitation {
    pub fn secret(&self) -> &[u8; TOKEN_LEN] {
        &self.token
    }
}

struct Pending {
    peer: u128,
    role: Role,
    expires_ms: u64,
    lease_ms: u64,
}

pub(crate) struct Approval {
    pub peer: u128,
    pub role: Role,
    pub lease_ms: u64,
}

#[derive(Default)]
pub struct Invitations {
    pending: BTreeMap<[u8; TOKEN_LEN], Pending>,
    now: u64,
}

fn hash(token: &[u8; TOKEN_LEN]) -> [u8; TOKEN_LEN] {
    digest::digest(&digest::SHA256, token)
        .as_ref()
        .try_into()
        .expect("SHA256 length")
}

impl Invitations {
    fn tick(&mut self, now: u64) -> Result<(), PairingError> {
        if now < self.now {
            return Err(PairingError::ClockRegression);
        }
        self.now = now;
        self.pending.retain(|_, entry| entry.expires_ms > now);
        Ok(())
    }

    pub fn issue(
        &mut self,
        peer: u128,
        role: Role,
        now: u64,
        ttl_ms: u64,
        lease_ms: u64,
    ) -> Result<Invitation, PairingError> {
        self.tick(now)?;
        if peer == 0 || ttl_ms == 0 || ttl_ms > MAX_TTL_MS || lease_ms == 0 || lease_ms > 86_400_000
        {
            return Err(PairingError::Invalid);
        }
        if self.pending.len() >= MAX_INVITES {
            return Err(PairingError::Capacity);
        }
        let expires_ms = now.checked_add(ttl_ms).ok_or(PairingError::Invalid)?;
        let mut token = [0; TOKEN_LEN];
        SystemRandom::new()
            .fill(&mut token)
            .map_err(|_| PairingError::Random)?;
        let key = hash(&token);
        if self.pending.contains_key(&key) {
            return Err(PairingError::Random);
        }
        self.pending.insert(
            key,
            Pending {
                peer,
                role,
                expires_ms,
                lease_ms,
            },
        );
        Ok(Invitation { token, expires_ms })
    }

    pub(crate) fn redeem(
        &mut self,
        token: &[u8; TOKEN_LEN],
        now: u64,
    ) -> Result<Approval, PairingError> {
        self.tick(now)?;
        let entry = self
            .pending
            .remove(&hash(token))
            .ok_or(PairingError::Denied)?;
        Ok(Approval {
            peer: entry.peer,
            role: entry.role,
            lease_ms: entry.lease_ms,
        })
    }

    pub fn revoke_peer(&mut self, peer: u128) {
        self.pending.retain(|_, entry| entry.peer != peer);
    }

    pub fn clear(&mut self) {
        self.pending.clear();
    }
}
