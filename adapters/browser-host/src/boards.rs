//! Bounded guest-board directory. Every board owns the existing Gateway and journal.
use crate::Result;
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    collections::BTreeMap,
    fs::{self, DirBuilder, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uib_board::{journal::JournaledBoard, runtime::RoomRuntime, session::Role};
use uib_browser_host::Gateway;

const MAX_BOARDS: usize = 64;
const OWNER_TTL: u64 = 30 * 24 * 3600;
const OWNER_CONTEXT: &[u8] = b"uib-board-owner-v1";
struct Entry {
    owner: [u8; 32],
    expires: u64,
    gateway: Option<Arc<Gateway>>,
}
pub struct Boards {
    root: PathBuf,
    origin: String,
    entries: Mutex<BTreeMap<String, Entry>>,
    creations: Mutex<(Instant, u32)>,
}
fn secret() -> Result<String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "random failure")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}
fn owner_key(value: &str) -> hmac::Key {
    hmac::Key::new(hmac::HMAC_SHA256, value.as_bytes())
}
pub fn valid(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}
fn sync_directory(path: &std::path::Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
impl Boards {
    pub fn new(root: PathBuf, origin: String) -> Result<Self> {
        let mut builder = DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&root)?;
        let mut entries = BTreeMap::new();
        for entry in fs::read_dir(&root)? {
            let entry = entry?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid(&id) || !entry.file_type()?.is_dir() {
                continue;
            }
            let metadata = fs::read(entry.path().join("owner"))?;
            if metadata.len() != 40 || entries.len() >= MAX_BOARDS {
                return Err("invalid or oversized board directory".into());
            }
            entries.insert(
                id,
                Entry {
                    owner: metadata[..32].try_into()?,
                    expires: u64::from_le_bytes(metadata[32..].try_into()?),
                    gateway: None,
                },
            );
        }
        Ok(Self {
            root,
            origin,
            entries: Mutex::new(entries),
            creations: Mutex::new((Instant::now(), 0)),
        })
    }

    fn open_gateway(&self, id: &str) -> Result<Arc<Gateway>> {
        let journal = JournaledBoard::open(&self.root.join(id).join("journal"))
            .map_err(|e| format!("{e:?}"))?;
        let runtime = RoomRuntime::new(1, journal).map_err(|e| format!("{e:?}"))?;
        Ok(Arc::new(
            Gateway::new_persistent_board(
                runtime,
                self.origin.clone(),
                id,
                &self.root.join(id).join("devices"),
            )
            .map_err(|e| format!("{e:?}"))?,
        ))
    }

    pub fn create(&self) -> Result<(String, String, Arc<Gateway>)> {
        {
            let mut rate = self.creations.lock().map_err(|_| "creation lock")?;
            if rate.0.elapsed() >= Duration::from_secs(60) {
                *rate = (Instant::now(), 0);
            }
            if rate.1 >= 12 {
                return Err("board creation limit".into());
            }
            rate.1 += 1;
        }
        let mut entries = self.entries.lock().map_err(|_| "directory lock")?;
        if entries.len() >= MAX_BOARDS {
            return Err("board capacity".into());
        }
        let id = secret()?;
        let owner = secret()?;
        let tag = hmac::sign(&owner_key(&owner), OWNER_CONTEXT);
        let expires = now()?.checked_add(OWNER_TTL).ok_or("clock")?;
        let path = self.root.join(&id);
        fs::create_dir(&path)?;
        let result = (|| -> Result<Arc<Gateway>> {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(path.join("owner"))?;
            file.write_all(tag.as_ref())?;
            file.write_all(&expires.to_le_bytes())?;
            file.sync_all()?;
            let gateway = self.open_gateway(&id)?;
            sync_directory(&path)?;
            sync_directory(&self.root)?;
            Ok(gateway)
        })();
        let gateway = match result {
            Ok(gateway) => gateway,
            Err(error) => {
                // Only an unpublished, freshly created directory is removed.
                let _ = fs::remove_dir_all(&path);
                return Err(error);
            }
        };
        entries.insert(
            id.clone(),
            Entry {
                owner: tag.as_ref().try_into()?,
                expires,
                gateway: Some(gateway.clone()),
            },
        );
        Ok((id, owner, gateway))
    }

    fn load(&self, id: &str, entry: &mut Entry) -> Option<Arc<Gateway>> {
        if entry.gateway.is_none() {
            entry.gateway = Some(self.open_gateway(id).ok()?);
        }
        entry.gateway.clone()
    }

    pub fn get(&self, id: &str) -> Option<Arc<Gateway>> {
        if !valid(id) {
            return None;
        }
        let mut entries = self.entries.lock().ok()?;
        self.load(id, entries.get_mut(id)?)
    }

    pub fn authorized(&self, id: &str, owner: &str) -> Option<Arc<Gateway>> {
        if !valid(id) || !valid(owner) {
            return None;
        }
        let mut entries = self.entries.lock().ok()?;
        let entry = entries.get_mut(id)?;
        if entry.expires <= now().ok()?
            || hmac::verify(&owner_key(owner), OWNER_CONTEXT, &entry.owner).is_err()
        {
            return None;
        }
        self.load(id, entry)
    }

    pub fn invitation(&self, id: &str, gateway: &Gateway, role: Role) -> Result<(String, u128)> {
        let (url, peer) = gateway
            .browser_invitation_with_peer(role)
            .map_err(|e| format!("{e:?}"))?;
        let token = url.rsplit_once("#pair=").ok_or("invitation format")?.1;
        Ok((format!("{}/#board={id}&pair={token}", self.origin), peer))
    }
}
