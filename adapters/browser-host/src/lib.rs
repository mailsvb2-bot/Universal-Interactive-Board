//! Browser transport adapter. TLS termination is required before HTTP upgrade.
//! All accepted graph operations are executed by RoomRuntime.
use std::{
    io::{self, Read, Write},
    sync::Mutex,
    time::Instant,
};
use tungstenite::{
    accept_hdr_with_config,
    handshake::server::{ErrorResponse, Request, Response},
    http::StatusCode,
    protocol::WebSocketConfig,
    Message as WsMessage,
};
use uib_board::{
    runtime::RoomRuntime,
    session::{Grant, Role},
};
use uib_lan::pairing::Invitations;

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

struct State {
    room: RoomRuntime,
    invites: Invitations,
}

pub struct Gateway {
    state: Mutex<State>,
    origin: String,
    clock: Instant,
}

impl Gateway {
    pub fn new(room: RoomRuntime, origin: String) -> Result<Self, Error> {
        if !origin.starts_with("https://") || origin.contains(['\r', '\n']) {
            return Err(Error::Protocol);
        }
        Ok(Self {
            state: Mutex::new(State {
                room,
                invites: Invitations::default(),
            }),
            origin,
            clock: Instant::now(),
        })
    }

    fn now(&self) -> u64 {
        self.clock.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
    }

    pub fn invite(&self, peer: u128, role: Role) -> Result<String, Error> {
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let invite = state
            .invites
            .issue(peer, role, self.now(), INVITE_TTL, LEASE)
            .map_err(|_| Error::Unauthorized)?;
        Ok(invite.secret().iter().map(|b| format!("{b:02x}")).collect())
    }

    fn redeem(&self, token: &str) -> Result<Grant, Error> {
        if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Unauthorized);
        }
        let mut bytes = [0; 32];
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&token[i * 2..i * 2 + 2], 16)
                .map_err(|_| Error::Unauthorized)?;
        }
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        let now = self.now();
        let entry = state
            .invites
            .redeem(&bytes, now)
            .map_err(|_| Error::Unauthorized)?;
        state
            .room
            .approve(entry.peer, entry.role, now, entry.lease_ms)
            .map_err(Error::Runtime)
    }

    pub fn revoke(&self, peer: u128) -> Result<(), Error> {
        let mut state = self.state.lock().map_err(|_| Error::Lock)?;
        state.invites.revoke_peer(peer);
        state.room.revoke(peer);
        Ok(())
    }

    pub fn serve<S: Read + Write>(&self, stream: S) -> Result<(), Error> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_PACKET))
            .max_frame_size(Some(MAX_PACKET))
            .max_write_buffer_size(MAX_PACKET * 4);
        let mut ws = accept_hdr_with_config(
            stream,
            |req: &Request, response: Response| {
                let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
                if req.uri().path() != "/room"
                    || req.uri().query().is_some()
                    || origin != Some(self.origin.as_str())
                {
                    let mut denied = ErrorResponse::new(Some("Forbidden".into()));
                    *denied.status_mut() = StatusCode::FORBIDDEN;
                    Err(denied)
                } else {
                    Ok(response)
                }
            },
            Some(config),
        )
        .map_err(|_| Error::Handshake)?;
        let WsMessage::Text(token) = ws.read().map_err(Error::WebSocket)? else {
            return Err(Error::Unauthorized);
        };
        let grant = self.redeem(token.as_str())?;
        let result = (|| {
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
                match ws.read().map_err(Error::WebSocket)? {
                    WsMessage::Binary(bytes) => {
                        let response = self
                            .state
                            .lock()
                            .map_err(|_| Error::Lock)?
                            .room
                            .receive(grant, &bytes, self.now())
                            .map_err(Error::Runtime)?;
                        if let Some(packet) = response {
                            ws.send(WsMessage::Binary(packet.into()))
                                .map_err(Error::WebSocket)?;
                        }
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
            state.room.disconnect(grant, self.now());
        }
        result
    }
}
