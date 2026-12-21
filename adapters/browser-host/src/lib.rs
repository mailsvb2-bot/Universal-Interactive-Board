//! Browser transport adapter. TLS termination is required before HTTP upgrade.
//! All accepted graph operations are executed by RoomRuntime.
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    sync::{
        mpsc::{self, SyncSender, TrySendError},
        Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tungstenite::{
    accept_hdr_with_config,
    handshake::server::{ErrorResponse, Request, Response},
    http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue, StatusCode},
    protocol::WebSocketConfig,
    Message as WsMessage,
};
use uib_board::protocol::Message;
use uib_board::{
    runtime::RoomRuntime,
    session::{Grant, Role},
};
use uib_lan::pairing::Invitations;

const ROOM_PROTOCOL: &str = "uib-room-ink-v1";
const MAX_PACKET: usize = 300_000;
const INVITE_TTL: u64 = 120_000;
const LEASE: u64 = 3_600_000;

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    WebSocket(tungstenite::Error),
    Handshake,
    Unauthorized,
    Protocol,
    Runtime(uib_board::runtime::RuntimeError),
    Lock,
}

type Subscriber = (Grant, SyncSender<Vec<u8>>, std::collections::BTreeSet<u128>);

struct State {
    room: RoomRuntime,
    invites: Invitations,
    subscribers: BTreeMap<u128, Subscriber>,
    next_browser_peer: u128,
    owner_published: bool,
    publication_path: Option<std::path::PathBuf>,
}

pub struct Gateway {
    state: Mutex<State>,
    origin: String,
    route: String,
    clock: Instant,
    epoch: u64,
}

impl State {
    // Initial publication is a durable lifecycle fact, not socket presence.
    fn publish_owner(&mut self) -> Result<(), Error> {
        if self.owner_published {
            return Ok(());
        }
        if let Some(path) = &self.publication_path {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(path)
                .map_err(Error::Io)?;
            file.sync_all().map_err(Error::Io)?;
            #[cfg(unix)]
            if let Some(parent) = path.parent() {
                std::fs::File::open(parent)
                    .and_then(|directory| directory.sync_all())
                    .map_err(Error::Io)?;
            }
        }
        self.owner_published = true;
        Ok(())
    }

    fn remove_peer(&mut self, peer: u128) {
        self.subscribers.remove(&peer);
        let ids = self.room.preview_ids_for(peer);
        self.room.revoke(peer);
        {
            for stroke_id in ids {
                if let Ok(packet) = (Message::Cancel { room: 1, stroke_id }).encode() {
                    self.broadcast(peer, &packet);
                }
            }
        }
    }
    fn broadcast(&mut self, source: u128, packet: &[u8]) {
        let mut overflow = Vec::new();
        let Ok(message) = Message::decode(packet) else {
            return;
        };
        for (&peer, (_, sender, seen)) in &mut self.subscribers {
            let deliver = match &message {
                Message::Begin { stroke, .. } | Message::PageBegin { stroke, .. } => {
                    seen.insert(stroke.id);
                    true
                }
                Message::Update { stroke_id, .. } => seen.contains(stroke_id),
                Message::Cancel { stroke_id, .. } => seen.remove(stroke_id),
                Message::Stroke { stroke, .. } | Message::PageStroke { stroke, .. } => {
                    seen.remove(&stroke.id);
                    true
                }
                Message::InkReplacement { .. }
                | Message::Text { .. }
                | Message::Page { .. }
                | Message::Edit { .. } => true,
                _ => false,
            };
            if !deliver {
                continue;
            }
            if peer == source {
                continue;
            }
            let durable = matches!(
                &message,
                Message::Stroke { .. }
                    | Message::Edit { .. }
                    | Message::Page { .. }
                    | Message::Text { .. }
                    | Message::InkReplacement { .. }
                    | Message::PageStroke { .. }
            );
            match sender.try_send(if durable { Vec::new() } else { packet.to_vec() }) {
                Ok(()) => {}
                // Durable work already belongs to the journal. A full notification
                // queue is not a lost operation: periodic replay repairs it.
                Err(TrySendError::Full(_)) if durable => {}
                Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => {
                    overflow.push(peer);
                }
            }
        }
        for peer in overflow {
            self.remove_peer(peer);
        }
    }
}

impl Gateway {
    pub fn new(room: RoomRuntime, origin: String) -> Result<Self, Error> {
        Self::with_route(room, origin, "/room".into())
    }

    pub fn new_for_board(room: RoomRuntime, origin: String, id: &str) -> Result<Self, Error> {
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Protocol);
        }
        Self::with_route(room, origin, format!("/room/{id}"))
    }

    fn with_route(room: RoomRuntime, origin: String, route: String) -> Result<Self, Error> {
        if !origin.starts_with("https://") || origin.contains(['\r', '\n']) {
            return Err(Error::Protocol);
        }
        Self::with_invites(room, origin, route, Invitations::default(), 0)
    }

    pub fn new_persistent_board(
        room: RoomRuntime,
        origin: String,
        id: &str,
        path: &std::path::Path,
    ) -> Result<Self, Error> {
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Protocol);
        }
        let epoch = u64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| Error::Protocol)?
                .as_millis(),
        )
        .map_err(|_| Error::Protocol)?;
        let invites = Invitations::open_devices(path, epoch).map_err(|_| Error::Protocol)?;
        let gateway = Self::with_invites(room, origin, format!("/room/{id}"), invites, epoch)?;
        {
            let mut state = gateway.state.lock().map_err(|_| Error::Lock)?;
            let publication = path.with_file_name("published-v1");
            state.owner_published = publication.try_exists().map_err(Error::Io)?;
            state.publication_path = Some(publication);
        }
        Ok(gateway)
    }

    fn with_invites(
        room: RoomRuntime,
        origin: String,
        route: String,
        invites: Invitations,
        epoch: u64,
    ) -> Result<Self, Error> {
        if !origin.starts_with("https://") || origin.contains(['\r', '\n']) {
            return Err(Error::Protocol);
        }
        let next_browser_peer = invites.next_browser_peer().map_err(|_| Error::Protocol)?;
        Ok(Self {
            state: Mutex::new(State {
                room,
                invites,
                subscribers: BTreeMap::new(),
                next_browser_peer,
                owner_published: false,
                publication_path: None,
            }),
            origin,
            route,
            clock: Instant::now(),
            epoch,
        })
    }

    fn now(&self) -> u64 {
        self.epoch
            .saturating_add(self.clock.elapsed().as_millis().min(u128::from(u64::MAX)) as u64)
    }

    pub fn invite(&self, peer: u128, role: Role) -> Result<String, Error> {
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let invite = state
            .invites
            .issue(peer, role, self.now(), INVITE_TTL, LEASE)
            .map_err(|_| Error::Unauthorized)?;
        Ok(invite.secret().iter().map(|b| format!("{b:02x}")).collect())
    }

    /// Browser and console invitations share the exact same bounded registry.
    /// The caller must already have authenticated the local operator.
    pub fn browser_invitation(&self, role: Role) -> Result<String, Error> {
        self.browser_invitation_with_peer(role).map(|(url, _)| url)
    }

    pub fn browser_invitation_with_peer(&self, role: Role) -> Result<(String, u128), Error> {
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let peer = state.next_browser_peer;
        state.next_browser_peer = peer.checked_add(1).ok_or(Error::Protocol)?;
        let invite = state
            .invites
            .issue(peer, role, self.now(), INVITE_TTL, LEASE)
            .map_err(|_| Error::Unauthorized)?;
        let token: String = invite.secret().iter().map(|b| format!("{b:02x}")).collect();
        Ok((format!("{}/#pair={token}", self.origin), peer))
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn browser_claim(&self, token: &str) -> Result<(String, String), Error> {
        let bytes = parse_secret(token)?;
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let (device, transport) = state
            .invites
            .claim_browser(&bytes, self.now())
            .map_err(|_| Error::Unauthorized)?;
        Ok((
            encode_secret(device.secret()),
            format!("resume:{}", encode_secret(transport.secret())),
        ))
    }

    pub fn browser_resume(&self, token: &str) -> Result<String, Error> {
        let bytes = parse_secret(token)?;
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let transport = state
            .invites
            .resume_browser(&bytes, self.now())
            .map_err(|_| Error::Unauthorized)?;
        Ok(format!("resume:{}", encode_secret(transport.secret())))
    }

    pub fn participants(&self) -> Result<Vec<(u128, Role)>, Error> {
        let state = self.state.lock().map_err(|_| Error::Lock)?;
        let now = self.now();
        Ok(state
            .subscribers
            .values()
            .filter(|(grant, _, _)| grant.expires_ms > now)
            .map(|(grant, _, _)| (grant.peer, grant.role))
            .collect())
    }

    /// Owner view includes offline browser grants, not just live sockets.
    pub fn managed_participants(&self) -> Result<Vec<(u128, Role, bool, bool)>, Error> {
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let now = self.now();
        let devices = state
            .invites
            .browser_participants(now)
            .map_err(|_| Error::Unauthorized)?;
        let mut peers = BTreeMap::new();
        for (peer, role) in devices {
            peers.insert(peer, (role, false, false));
        }
        let grants: Vec<_> = state
            .subscribers
            .values()
            .map(|(grant, _, _)| *grant)
            .filter(|grant| grant.expires_ms > now)
            .collect();
        for grant in grants {
            let ready = state
                .room
                .peer_caught_up(grant, now)
                .map_err(Error::Runtime)?;
            let ready =
                ready && (self.route == "/room" || grant.peer == 1 || state.owner_published);
            peers.insert(grant.peer, (grant.role, true, ready));
        }
        Ok(peers
            .into_iter()
            .map(|(peer, (role, online, ready))| (peer, role, online, ready))
            .collect())
    }

    fn redeem(&self, token: &str, sender: SyncSender<Vec<u8>>) -> Result<(Grant, String), Error> {
        let (resume, token) = token
            .strip_prefix("resume:")
            .map_or((false, token), |t| (true, t));
        let bytes = parse_secret(token)?;
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let now = self.now();
        let entry = if resume {
            state.invites.redeem_resume(&bytes, now)
        } else {
            state.invites.redeem(&bytes, now)
        }
        .map_err(|_| Error::Unauthorized)?;
        // Clear any superseded transport before issuing the next grant.
        state.remove_peer(entry.peer);
        let grant = state
            .room
            .approve(entry.peer, entry.role, now, entry.lease_ms)
            .map_err(Error::Runtime)?;
        let credential = match state.invites.issue_resume(grant, now) {
            Ok(credential) => credential,
            Err(_) => {
                state.remove_peer(grant.peer);
                return Err(Error::Unauthorized);
            }
        };
        let secret = credential
            .secret()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        state
            .subscribers
            .insert(grant.peer, (grant, sender, Default::default()));
        Ok((grant, secret))
    }

    pub fn revoke(&self, peer: u128) -> Result<(), Error> {
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let result = state.invites.revoke_browser_peer(peer);
        state.remove_peer(peer);
        result.map_err(|_| Error::Protocol)
    }

    pub fn serve<S: Read + Write>(
        &self,
        stream: S,
        paired: impl FnOnce(&mut S) -> io::Result<()>,
    ) -> Result<(), Error> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_PACKET))
            .max_frame_size(Some(MAX_PACKET))
            .max_write_buffer_size(MAX_PACKET * 4);
        let mut ws = accept_hdr_with_config(
            stream,
            |req: &Request, mut response: Response| {
                let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
                if req.uri().path() != self.route
                    || req.uri().query().is_some()
                    || origin != Some(self.origin.as_str())
                {
                    let mut denied = ErrorResponse::new(Some("Forbidden".into()));
                    *denied.status_mut() = StatusCode::FORBIDDEN;
                    Err(denied)
                } else if !req
                    .headers()
                    .get_all(SEC_WEBSOCKET_PROTOCOL)
                    .iter()
                    .any(|value| {
                        value.to_str().is_ok_and(|value| {
                            value
                                .split(',')
                                .any(|protocol| protocol.trim() == ROOM_PROTOCOL)
                        })
                    })
                {
                    let mut denied =
                        ErrorResponse::new(Some("Reload using the current board client".into()));
                    *denied.status_mut() = StatusCode::BAD_REQUEST;
                    Err(denied)
                } else {
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static(ROOM_PROTOCOL),
                    );
                    Ok(response)
                }
            },
            Some(config),
        )
        .map_err(|_| Error::Handshake)?;
        let WsMessage::Text(token) = ws.read().map_err(Error::WebSocket)? else {
            return Err(Error::Unauthorized);
        };
        let (sender, receiver) = mpsc::sync_channel(64);
        let (grant, credential) = self.redeem(token.as_str(), sender)?;
        let result = (|| {
            // Rotation is delivered before the role message. Never place a
            // continuation secret in a URL, log, or persistent browser store.
            ws.send(WsMessage::Text(format!("resume:{credential}").into()))
                .map_err(Error::WebSocket)?;
            paired(ws.get_mut()).map_err(Error::Io)?;
            ws.send(WsMessage::Text(
                if grant.role == Role::Editor {
                    "paired-editor"
                } else {
                    "paired-viewer"
                }
                .into(),
            ))
            .map_err(Error::WebSocket)?;
            loop {
                {
                    let mut state = self.state.lock().map_err(|_| Error::Lock)?;
                    state
                        .room
                        .check_grant(grant, self.now())
                        .map_err(Error::Runtime)?;
                    if state.subscribers.get(&grant.peer).map(|(g, _, _)| *g) != Some(grant) {
                        return Err(Error::Unauthorized);
                    }
                }
                let mut changed = false;
                for packet in receiver.try_iter().take(64) {
                    if packet.is_empty() {
                        changed = true;
                    } else {
                        ws.send(WsMessage::Binary(packet.into()))
                            .map_err(Error::WebSocket)?;
                    }
                }
                if changed {
                    ws.send(WsMessage::Text("changed".into()))
                        .map_err(Error::WebSocket)?;
                }
                let message = match ws.read() {
                    Ok(message) => message,
                    Err(tungstenite::Error::Io(error))
                        if matches!(
                            error.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue
                    }
                    Err(error) => return Err(Error::WebSocket(error)),
                };
                match message {
                    WsMessage::Binary(bytes) => {
                        let response = {
                            let mut state = self.state.lock().map_err(|_| Error::Lock)?;
                            let response = match state.room.receive(grant, &bytes, self.now()) {
                                Ok(response) => response,
                                Err(uib_board::runtime::RuntimeError::Sync(
                                    uib_board::sync::SyncError::Journal(
                                        uib_board::journal::JournalError::Document(
                                            uib_board::ApplyError::ConflictingId,
                                        ),
                                    ),
                                )) if bytes.get(1) == Some(&11) => {
                                    // A rejected envelope has no durable ACK and must
                                    // never be advertised as a committed operation.
                                    let id: String =
                                        bytes[18..34].iter().map(|b| format!("{b:02x}")).collect();
                                    drop(state);
                                    ws.send(WsMessage::Text(format!("ink-conflict:{id}").into()))
                                        .map_err(Error::WebSocket)?;
                                    continue;
                                }
                                Err(error) => return Err(Error::Runtime(error)),
                            };
                            // Only validated transient packets are broadcast. Durable delivery
                            // continues to use the journal and replay/ACK path.
                            match Message::decode(&bytes).map_err(|_| Error::Protocol)? {
                                Message::Begin { .. }
                                | Message::PageBegin { .. }
                                | Message::Update { .. }
                                | Message::Cancel { .. } => state.broadcast(grant.peer, &bytes),
                                Message::Stroke { .. }
                                | Message::Edit { .. }
                                | Message::Page { .. }
                                | Message::Text { .. }
                                | Message::InkReplacement { .. }
                                | Message::PageStroke { .. } => {
                                    state.broadcast(grant.peer, &bytes);
                                }
                                Message::DurableAck { .. } => {}
                            }
                            response
                        };
                        if let Some(packet) = response {
                            ws.send(WsMessage::Binary(packet.into()))
                                .map_err(Error::WebSocket)?;
                        }
                    }
                    WsMessage::Text(command) if command == "leave" => {
                        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
                        if state.subscribers.get(&grant.peer).map(|(g, _, _)| *g) == Some(grant) {
                            let result = state.invites.revoke_browser_peer(grant.peer);
                            state.remove_peer(grant.peer);
                            result.map_err(|_| Error::Protocol)?;
                        }
                        return Ok(());
                    }
                    WsMessage::Text(command) if command == "replay-ready" => {
                        let ready = {
                            let mut state = self.state.lock().map_err(|_| Error::Lock)?;
                            let caught_up = state
                                .room
                                .peer_caught_up(grant, self.now())
                                .map_err(Error::Runtime)?;
                            // A scoped guest must not publish the old server journal
                            // while the owner is still uploading its local work.
                            if grant.peer == 1 && caught_up {
                                state.publish_owner()?;
                            }
                            caught_up
                                && (self.route == "/room"
                                    || grant.peer == 1
                                    || state.owner_published)
                        };
                        ws.send(WsMessage::Text(
                            if ready { "ready" } else { "not-ready" }.into(),
                        ))
                        .map_err(Error::WebSocket)?;
                    }
                    WsMessage::Text(command) if command == "replay" => {
                        let packets = self
                            .state
                            .lock()
                            .map_err(|_| Error::Lock)?
                            .room
                            .replay_next(grant, self.now())
                            .map_err(Error::Runtime)?;
                        for packet in packets {
                            ws.send(WsMessage::Binary(packet.into()))
                                .map_err(Error::WebSocket)?;
                        }
                        ws.send(WsMessage::Text("replay-end".into()))
                            .map_err(Error::WebSocket)?;
                    }
                    WsMessage::Ping(_) | WsMessage::Pong(_) => {
                        ws.flush().map_err(Error::WebSocket)?;
                    }
                    WsMessage::Close(_) => return Ok(()),
                    _ => return Err(Error::Protocol),
                }
            }
        })();
        // Clear only this connection's grant, never a replacement grant.
        if let Ok(mut state) = self.state.lock() {
            if state.subscribers.get(&grant.peer).map(|(g, _, _)| *g) == Some(grant) {
                state.remove_peer(grant.peer);
            }
            state.room.disconnect(grant, self.now());
        }
        result
    }
}

fn encode_secret(bytes: &[u8; 32]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn parse_secret(token: &str) -> Result<[u8; 32], Error> {
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::Unauthorized);
    }
    let mut bytes = [0; 32];
    for (i, byte) in bytes.iter_mut().enumerate() {
        *byte =
            u8::from_str_radix(&token[i * 2..i * 2 + 2], 16).map_err(|_| Error::Unauthorized)?;
    }
    Ok(bytes)
}
