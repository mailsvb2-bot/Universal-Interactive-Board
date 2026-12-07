//! Single session authority. Transport adapters must supply authenticated identities.
use std::collections::BTreeMap;

const MAX_PEERS: usize = 500;
const MAX_LEASE_MS: u64 = 86_400_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Viewer,
    Editor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grant {
    pub peer: u128,
    pub generation: u64,
    pub role: Role,
    pub expires_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionError {
    Invalid,
    Capacity,
    Revoked,
    Expired,
    ClockRegression,
    Closed,
    ReadOnly,
}

pub struct Session {
    room: u128,
    grants: BTreeMap<u128, Grant>,
    generation: u64,
    now_ms: u64,
    closed: bool,
}

impl Session {
    pub fn new(room: u128) -> Result<Self, SessionError> {
        if room == 0 {
            return Err(SessionError::Invalid);
        }
        Ok(Self {
            room,
            grants: BTreeMap::new(),
            generation: 0,
            now_ms: 0,
            closed: false,
        })
    }

    pub fn room(&self) -> u128 {
        self.room
    }

    fn advance(&mut self, now_ms: u64) -> Result<(), SessionError> {
        if now_ms < self.now_ms {
            return Err(SessionError::ClockRegression);
        }
        self.now_ms = now_ms;
        self.grants.retain(|_, grant| grant.expires_ms > now_ms);
        if self.closed {
            return Err(SessionError::Closed);
        }
        Ok(())
    }

    /// Called only by the local owner after authenticating the peer and approving access.
    pub fn approve(
        &mut self,
        peer: u128,
        role: Role,
        now_ms: u64,
        lease_ms: u64,
    ) -> Result<Grant, SessionError> {
        self.advance(now_ms)?;
        if peer == 0 || lease_ms == 0 || lease_ms > MAX_LEASE_MS {
            return Err(SessionError::Invalid);
        }
        if self.grants.len() >= MAX_PEERS && !self.grants.contains_key(&peer) {
            return Err(SessionError::Capacity);
        }
        let expires_ms = now_ms.checked_add(lease_ms).ok_or(SessionError::Invalid)?;
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or(SessionError::Capacity)?;
        let grant = Grant {
            peer,
            generation: self.generation,
            role,
            expires_ms,
        };
        self.grants.insert(peer, grant);
        Ok(grant)
    }

    pub fn authorize(
        &mut self,
        grant: Grant,
        write: bool,
        now_ms: u64,
    ) -> Result<(), SessionError> {
        self.advance(now_ms)?;
        if grant.expires_ms <= now_ms {
            return Err(SessionError::Expired);
        }
        if self.grants.get(&grant.peer) != Some(&grant) {
            return Err(SessionError::Revoked);
        }
        if write && grant.role != Role::Editor {
            return Err(SessionError::ReadOnly);
        }
        Ok(())
    }

    pub fn revoke(&mut self, peer: u128) {
        self.grants.remove(&peer);
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.grants.clear();
    }

    pub(crate) fn contains(&self, peer: u128) -> bool {
        self.grants.contains_key(&peer)
    }

    pub(crate) fn tick(&mut self, now_ms: u64) -> Result<(), SessionError> {
        self.advance(now_ms)
    }

    pub fn active_peers(&self) -> usize {
        self.grants.len()
    }
}
