//! Single-use random bearer invitations, issued only by the local room owner.
//! Raw invitations are secrets: never log or persist them.
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::collections::BTreeMap;
use uib_board::session::Role;

const MAX_INVITES: usize = 32;
const MAX_RESUMES: usize = 500;
const MAX_TTL_MS: u64 = 120_000;
const DEVICE_STORE_MAX: u64 = 4_000_000;
const DEVICE_RECORD_SIZE: u64 = 57;
pub(crate) const TOKEN_LEN: usize = 32;

#[derive(Debug, PartialEq, Eq)]
pub enum PairingError {
    Invalid,
    Capacity,
    Random,
    ClockRegression,
    Denied,
    Storage,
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
    devices: BTreeMap<[u8; TOKEN_LEN], Resume>,
    pending: BTreeMap<[u8; TOKEN_LEN], Pending>,
    now: u64,
    device_store: Option<std::fs::File>,
    storage_failed: bool,
    highest_device_peer: u128,
}

fn hash(token: &[u8; TOKEN_LEN]) -> [u8; TOKEN_LEN] {
    digest::digest(&digest::SHA256, token)
        .as_ref()
        .try_into()
        .expect("SHA256 length")
}

impl Invitations {
    /// Persist only hashed browser credentials. Pending QR and transport
    /// credentials intentionally remain volatile. The caller supplies epoch ms.
    pub fn open_devices(path: &std::path::Path, now: u64) -> Result<Self, PairingError> {
        use std::io::Read;
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .append(true)
            .create(true)
            .open(path)
            .map_err(|_| PairingError::Storage)?;
        file.try_lock().map_err(|_| PairingError::Storage)?;
        let mut bytes = Vec::new();
        (&mut file)
            .take(DEVICE_STORE_MAX + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| PairingError::Storage)?;
        if bytes.len() as u64 > DEVICE_STORE_MAX || !bytes.len().is_multiple_of(57) {
            return Err(PairingError::Storage);
        }
        let mut result = Self::default();
        for row in bytes.as_chunks::<57>().0 {
            let key: [u8; TOKEN_LEN] = row[..32].try_into().unwrap();
            let peer = u128::from_le_bytes(row[32..48].try_into().unwrap());
            let expires_ms = u64::from_le_bytes(row[49..57].try_into().unwrap());
            result.highest_device_peer = result.highest_device_peer.max(peer);
            match row[48] {
                0 | 1 if peer >= (1u128 << 64) => {
                    if expires_ms > now && expires_ms - now <= 86_400_000 {
                        let role = if row[48] == 0 {
                            Role::Viewer
                        } else {
                            Role::Editor
                        };
                        result.devices.insert(
                            key,
                            Resume {
                                peer,
                                role,
                                expires_ms,
                            },
                        );
                    }
                }
                2 => result.devices.retain(|_, entry| entry.peer != peer),
                _ => return Err(PairingError::Storage),
            }
        }
        if result.devices.len() > MAX_RESUMES {
            return Err(PairingError::Storage);
        }
        file.sync_all().map_err(|_| PairingError::Storage)?;
        #[cfg(unix)]
        std::fs::File::open(path.parent().ok_or(PairingError::Storage)?)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| PairingError::Storage)?;
        result.now = now;
        result.device_store = Some(file);
        Ok(result)
    }

    fn persist_device(
        &mut self,
        key: [u8; TOKEN_LEN],
        peer: u128,
        kind: u8,
        expires_ms: u64,
    ) -> Result<(), PairingError> {
        use std::io::Write;
        if self.storage_failed {
            return Err(PairingError::Storage);
        }
        let Some(file) = &mut self.device_store else {
            return Ok(());
        };
        // Reserve a tombstone for every active device, including this claim.
        // Capacity exhaustion must not prevent an owner from revoking access.
        let len = file.metadata().map_err(|_| PairingError::Storage)?.len();
        let reserve = if kind == 2 {
            0
        } else {
            (self.devices.len() as u64 + 1) * DEVICE_RECORD_SIZE
        };
        if len + DEVICE_RECORD_SIZE + reserve > DEVICE_STORE_MAX {
            return Err(PairingError::Capacity);
        }
        let mut row = [0; 57];
        row[..32].copy_from_slice(&key);
        row[32..48].copy_from_slice(&peer.to_le_bytes());
        row[48] = kind;
        row[49..].copy_from_slice(&expires_ms.to_le_bytes());
        let result = file.write_all(&row).and_then(|()| file.sync_all());
        if result.is_err() {
            self.storage_failed = true;
            return Err(PairingError::Storage);
        }
        Ok(())
    }

    pub fn next_browser_peer(&self) -> Result<u128, PairingError> {
        self.highest_device_peer
            .max((1u128 << 64) - 1)
            .checked_add(1)
            .ok_or(PairingError::Capacity)
    }

    fn tick(&mut self, now: u64) -> Result<(), PairingError> {
        if self.storage_failed {
            return Err(PairingError::Storage);
        }
        if now < self.now {
            return Err(PairingError::ClockRegression);
        }
        self.now = now;
        self.pending.retain(|_, entry| entry.expires_ms > now);
        self.resumes.retain(|_, entry| entry.expires_ms > now);
        self.devices.retain(|_, entry| entry.expires_ms > now);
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
        if self.pending.contains_key(&key)
            || self.resumes.contains_key(&key)
            || self.devices.contains_key(&key)
        {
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
        self.issue_continuation(grant.peer, grant.role, grant.expires_ms, now)
    }

    fn issue_continuation(
        &mut self,
        peer: u128,
        role: Role,
        expires_ms: u64,
        now: u64,
    ) -> Result<Invitation, PairingError> {
        self.tick(now)?;
        if peer == 0 || expires_ms <= now || expires_ms - now > 86_400_000 {
            return Err(PairingError::Invalid);
        }
        self.resumes.retain(|_, entry| entry.peer != peer);
        if self.resumes.len() >= MAX_RESUMES {
            return Err(PairingError::Capacity);
        }
        let (token, key) = self.fresh_token()?;
        self.resumes.insert(
            key,
            Resume {
                peer,
                role,
                expires_ms,
            },
        );
        Ok(Invitation { token, expires_ms })
    }

    fn fresh_token(&self) -> Result<([u8; TOKEN_LEN], [u8; TOKEN_LEN]), PairingError> {
        let mut token = [0; TOKEN_LEN];
        SystemRandom::new()
            .fill(&mut token)
            .map_err(|_| PairingError::Random)?;
        let key = hash(&token);
        if self.resumes.contains_key(&key)
            || self.pending.contains_key(&key)
            || self.devices.contains_key(&key)
        {
            return Err(PairingError::Random);
        }
        Ok((token, key))
    }

    /// Exchange an original QR once for a browser credential and a one-time
    /// continuation. The credential cannot extend or change the granted role.
    pub fn claim_browser(
        &mut self,
        token: &[u8; TOKEN_LEN],
        now: u64,
    ) -> Result<(Invitation, Invitation), PairingError> {
        self.tick(now)?;
        if self.devices.len() >= MAX_RESUMES {
            return Err(PairingError::Capacity);
        }
        let entry = self.redeem(token, now)?;
        if entry.peer < (1u128 << 64) {
            return Err(PairingError::Denied);
        }
        let expires_ms = now
            .checked_add(entry.lease_ms)
            .ok_or(PairingError::Invalid)?;
        let transport = self.issue_continuation(entry.peer, entry.role, expires_ms, now)?;
        let (token, key) = self.fresh_token()?;
        let kind = if entry.role == Role::Viewer { 0 } else { 1 };
        if let Err(error) = self.persist_device(key, entry.peer, kind, expires_ms) {
            self.resumes.retain(|_, resume| resume.peer != entry.peer);
            return Err(error);
        }
        self.highest_device_peer = self.highest_device_peer.max(entry.peer);
        self.devices.insert(
            key,
            Resume {
                peer: entry.peer,
                role: entry.role,
                expires_ms,
            },
        );
        Ok((Invitation { token, expires_ms }, transport))
    }

    pub fn resume_browser(
        &mut self,
        token: &[u8; TOKEN_LEN],
        now: u64,
    ) -> Result<Invitation, PairingError> {
        self.tick(now)?;
        let entry = self.devices.get(&hash(token)).ok_or(PairingError::Denied)?;
        let (peer, role, expires_ms) = (entry.peer, entry.role, entry.expires_ms);
        self.issue_continuation(peer, role, expires_ms, now)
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

    /// Include disconnected but still authorized browsers in owner management.
    pub fn browser_participants(&mut self, now: u64) -> Result<Vec<(u128, Role)>, PairingError> {
        self.tick(now)?;
        Ok(self
            .devices
            .values()
            .map(|entry| (entry.peer, entry.role))
            .collect())
    }

    pub fn revoke_browser_peer(&mut self, peer: u128) -> Result<(), PairingError> {
        let result = if self.devices.values().any(|entry| entry.peer == peer) {
            self.persist_device([0; TOKEN_LEN], peer, 2, 0)
        } else {
            Ok(())
        };
        self.revoke_peer(peer);
        result
    }

    pub fn revoke_peer(&mut self, peer: u128) {
        self.pending.retain(|_, entry| entry.peer != peer);
        self.resumes.retain(|_, entry| entry.peer != peer);
        self.devices.retain(|_, entry| entry.peer != peer);
    }

    pub fn clear(&mut self) {
        self.pending.clear();
        self.resumes.clear();
        self.devices.clear();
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
