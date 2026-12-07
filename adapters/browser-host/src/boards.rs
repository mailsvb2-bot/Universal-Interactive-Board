//! Bounded guest-board directory. Each board uses the existing Gateway and journal.
use crate::Result;
use ring::{digest, rand::{SecureRandom, SystemRandom}};
use std::{collections::BTreeMap, path::PathBuf, sync::{Arc, Mutex}};
use uib_board::{journal::JournaledBoard, runtime::RoomRuntime, session::Role};
use uib_browser_host::Gateway;

const MAX_BOARDS: usize = 64;
struct Entry {
    owner: [u8; 32],
    gateway: Arc<Gateway>,
}
pub struct Boards {
    root: PathBuf,
    origin: String,
    entries: Mutex<BTreeMap<String, Entry>>,
}
fn secret() -> Result<String> {
    let mut bytes = [0; 32];
    SystemRandom::new().fill(&mut bytes).map_err(|_| "random failure")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
fn hash(value: &str) -> [u8; 32] {
    digest::digest(&digest::SHA256, value.as_bytes()).as_ref().try_into().expect("SHA256")
}
pub fn valid(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}
impl Boards {
    pub fn new(root: PathBuf, origin: String) -> Result<Self> {
        std::fs::create_dir_all(&root)?;
        Ok(Self { root, origin, entries: Mutex::new(BTreeMap::new()) })
    }
    pub fn create(&self) -> Result<(String, String, Arc<Gateway>)> {
        let mut entries = self.entries.lock().map_err(|_| "directory lock")?;
        if entries.len() >= MAX_BOARDS || std::fs::read_dir(&self.root)?.count() >= MAX_BOARDS {
            return Err("board capacity".into());
        }
        let id = secret()?;
        let owner = secret()?;
        let journal = JournaledBoard::open(&self.root.join(&id)).map_err(|e| format!("{e:?}"))?;
        let runtime = RoomRuntime::new(1, journal).map_err(|e| format!("{e:?}"))?;
        let gateway = Arc::new(Gateway::new(runtime, self.origin.clone()).map_err(|e| format!("{e:?}"))?);
        entries.insert(id.clone(), Entry { owner: hash(&owner), gateway: gateway.clone() });
        Ok((id, owner, gateway))
    }
    pub fn get(&self, id: &str) -> Option<Arc<Gateway>> {
        if !valid(id) { return None; }
        self.entries.lock().ok()?.get(id).map(|e| e.gateway.clone())
    }
    pub fn authorized(&self, id: &str, owner: &str) -> Option<Arc<Gateway>> {
        if !valid(id) || !valid(owner) { return None; }
        let entries = self.entries.lock().ok()?;
        let entry = entries.get(id)?;
        // Compare digests without an early exit.
        let candidate = hash(owner);
        let mut difference = 0u8;
        for (a, b) in candidate.iter().zip(entry.owner.iter()) { difference |= a ^ b; }
        if difference != 0 { return None; }
        Some(entry.gateway.clone())
    }
    pub fn invitation(&self, id: &str, gateway: &Gateway, role: Role) -> Result<String> {
        let url = gateway.browser_invitation(role).map_err(|e| format!("{e:?}"))?;
        let token = url.rsplit_once("#pair=").ok_or("invitation format")?.1;
        Ok(format!("{}/#board={id}&pair={token}", self.origin))
    }
}
