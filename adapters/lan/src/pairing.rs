//! Single-use random bearer invitations, issued only by the local room owner.
//! Invitations are secrets: do not log, persist, or transmit outside pinned TLS.
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::collections::BTreeMap;
use uib_board::session::Role;

const MAX_INVITES: usize = 32;
const MAX_RESUMES: usize = 500;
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

struct Resume {
    peer: u128,
    role: Role,
    expires_ms: u64,
}

struct Pending {
    peer: u128,
    role: Role,
    expires_ms: u64,
    lease_ms: u64,
}

pub struct Approval {
    pub peer: u128,
    pub role: Role,
    pub lease_ms: u64,
}

#[derive(Default)]
pub struct Invitations {
    resumes: BTreeMap<[u8; TOKEN_LEN], Resume>,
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
        self.resumes.retain(|_, entry| entry.expires_ms > now);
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

    pub fn redeem(&mut self, token: &[u8; TOKEN_LEN], now: u64) -> Result<Approval, PairingError> {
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

    /// Issue a continuation credential for an already-approved grant. The
    /// absolute deadline is inherited; no reconnect may extend it.
    pub fn issue_resume(
        &mut self,
        grant: uib_board::session::Grant,
        now: u64,
    ) -> Result<Invitation, PairingError> {
        self.tick(now)?;
        if grant.peer == 0 || grant.expires_ms <= now || grant.expires_ms - now > 86_400_000 {
            return Err(PairingError::Invalid);
        }
        self.resumes.retain(|_, entry| entry.peer != grant.peer);
        if self.resumes.len() >= MAX_RESUMES {
            return Err(PairingError::Capacity);
        }
        let mut token = [0; TOKEN_LEN];
        SystemRandom::new()
            .fill(&mut token)
            .map_err(|_| PairingError::Random)?;
        let key = hash(&token);
        if self.resumes.contains_key(&key) || self.pending.contains_key(&key) {
            return Err(PairingError::Random);
        }
        self.resumes.insert(
            key,
            Resume {
                peer: grant.peer,
                role: grant.role,
                expires_ms: grant.expires_ms,
            },
        );
        Ok(Invitation {
            token,
            expires_ms: grant.expires_ms,
        })
    }

    pub fn redeem_resume(
        &mut self,
        token: &[u8; TOKEN_LEN],
        now: u64,
    ) -> Result<Approval, PairingError> {
        self.tick(now)?;
        let entry = self
            .resumes
            .remove(&hash(token))
            .ok_or(PairingError::Denied)?;
        Ok(Approval {
            peer: entry.peer,
            role: entry.role,
            lease_ms: entry.expires_ms - now,
        })
    }

    pub fn revoke_peer(&mut self, peer: u128) {
        self.pending.retain(|_, entry| entry.peer != peer);
        self.resumes.retain(|_, entry| entry.peer != peer);
    }

    pub fn clear(&mut self) {
        self.pending.clear();
        self.resumes.clear();
    }
}

#[cfg(test)]
mod continuation_tests {
    use super::*;
    use uib_board::session::Grant;

    fn grant() -> Grant {
        Grant {
            peer: 7,
            generation: 1,
            role: Role::Viewer,
            expires_ms: 1000,
        }
    }

    #[test]
    fn continuation_consumes_token_preserves_deadline_and_role() {
        let mut invitations = Invitations::default();
        let credential = invitations.issue_resume(grant(), 100).unwrap();
        let approval = invitations.redeem_resume(credential.secret(), 400).unwrap();
        assert_eq!(approval.lease_ms, 600);
        assert_eq!(approval.role, Role::Viewer);
        assert!(invitations.redeem_resume(credential.secret(), 401).is_err());
    }

    #[test]
    fn continuation_expires_and_is_revocable() {
        let mut invitations = Invitations::default();
        let first = invitations.issue_resume(grant(), 100).unwrap();
        let second = invitations.issue_resume(grant(), 200).unwrap();
        assert!(invitations.redeem_resume(first.secret(), 201).is_err());
        invitations.revoke_peer(7);
        assert!(invitations.redeem_resume(second.secret(), 202).is_err());
        let third = invitations.issue_resume(grant(), 203).unwrap();
        assert!(invitations.redeem_resume(third.secret(), 1000).is_err());
    }
}
