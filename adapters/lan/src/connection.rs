//! Direct connection with a pinned server certificate and single-use pairing token.
//! No DNS lookup, discovery, relay, plaintext fallback or automatic listener.
use crate::identity::{client_config, server_name, Identity, IdentityError, ALPN};
use crate::pairing::{Invitations, PairingError, TOKEN_LEN};
use rustls::{ClientConnection, ServerConnection, StreamOwned};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uib_board::runtime::{RoomRuntime, RuntimeError};
use uib_board::session::{Grant, Role};
use uib_board::transport::{read_frame, write_frame};

const TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_MAGIC: &[u8; 8] = b"UIBPAIR1";
const ACCEPT_MAGIC: &[u8; 8] = b"UIBOK001";

#[derive(Debug)]
pub enum ConnectionError {
    Io(io::Error),
    Identity(IdentityError),
    Tls(rustls::Error),
    Pairing(PairingError),
    Runtime(RuntimeError),
    Protocol,
    NonLocal,
}

impl From<io::Error> for ConnectionError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

fn local(address: SocketAddr) -> bool {
    match address.ip() {
        std::net::IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }
    }
}

fn configure(socket: &TcpStream) -> io::Result<()> {
    socket.set_read_timeout(Some(TIMEOUT))?;
    socket.set_write_timeout(Some(TIMEOUT))?;
    socket.set_nodelay(true)
}

fn elapsed(clock: Instant) -> u64 {
    clock.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}

pub struct Host {
    listener: TcpListener,
    config: Arc<rustls::ServerConfig>,
    clock: Instant,
    invites: Invitations,
    room: RoomRuntime,
}

pub struct HostConnection {
    stream: StreamOwned<ServerConnection, TcpStream>,
    grant: Grant,
}

pub struct Client {
    stream: StreamOwned<ClientConnection, TcpStream>,
}

impl Host {
    pub fn bind(
        address: SocketAddr,
        identity: &Identity,
        room: RoomRuntime,
    ) -> Result<Self, ConnectionError> {
        if !local(address) {
            return Err(ConnectionError::NonLocal);
        }
        Ok(Self {
            listener: TcpListener::bind(address)?,
            config: identity
                .server_config()
                .map_err(ConnectionError::Identity)?,
            clock: Instant::now(),
            invites: Invitations::default(),
            room,
        })
    }

    pub fn address(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub fn issue(
        &mut self,
        peer: u128,
        role: Role,
        ttl_ms: u64,
        lease_ms: u64,
    ) -> Result<crate::pairing::Invitation, ConnectionError> {
        self.invites
            .issue(peer, role, elapsed(self.clock), ttl_ms, lease_ms)
            .map_err(ConnectionError::Pairing)
    }

    pub fn accept(&mut self) -> Result<HostConnection, ConnectionError> {
        let (socket, remote) = self.listener.accept()?;
        if !local(remote) {
            return Err(ConnectionError::NonLocal);
        }
        configure(&socket)?;
        let connection =
            ServerConnection::new(self.config.clone()).map_err(ConnectionError::Tls)?;
        let mut stream = StreamOwned::new(connection, socket);
        let mut request = [0; 8 + TOKEN_LEN];
        stream.read_exact(&mut request)?;
        if stream.conn.alpn_protocol() != Some(ALPN) || &request[..8] != REQUEST_MAGIC {
            return Err(ConnectionError::Protocol);
        }
        let token = request[8..].try_into().expect("fixed request length");
        let now = elapsed(self.clock);
        let approval = self
            .invites
            .redeem(&token, now)
            .map_err(ConnectionError::Pairing)?;
        let grant = self
            .room
            .approve(approval.peer, approval.role, now, approval.lease_ms)
            .map_err(ConnectionError::Runtime)?;
        if let Err(error) = stream.write_all(ACCEPT_MAGIC).and_then(|()| stream.flush()) {
            self.room.revoke(grant.peer);
            return Err(error.into());
        }
        Ok(HostConnection { stream, grant })
    }

    pub fn receive(&mut self, connection: &mut HostConnection) -> Result<bool, ConnectionError> {
        let Some(payload) = read_frame(&mut connection.stream)? else {
            return Ok(false);
        };
        // Refresh time after blocking I/O, not before.
        if let Some(response) = self
            .room
            .receive(connection.grant, &payload, elapsed(self.clock))
            .map_err(ConnectionError::Runtime)?
        {
            write_frame(&mut connection.stream, &response)?;
        }
        Ok(true)
    }

    pub fn send_replay(
        &mut self,
        connection: &mut HostConnection,
    ) -> Result<usize, ConnectionError> {
        let packets = self
            .room
            .replay_next(connection.grant, elapsed(self.clock))
            .map_err(ConnectionError::Runtime)?;
        for packet in &packets {
            write_frame(&mut connection.stream, packet)?;
        }
        Ok(packets.len())
    }

    pub fn revoke(&mut self, peer: u128) {
        self.invites.revoke_peer(peer);
        self.room.revoke(peer);
    }

    pub fn close(&mut self) {
        self.invites.clear();
        self.room.close();
    }

    pub fn diagnostics(&self) -> uib_board::runtime::Diagnostics {
        self.room.diagnostics()
    }
}

impl Client {
    pub fn connect(
        address: SocketAddr,
        certificate: &[u8],
        token: &[u8; TOKEN_LEN],
    ) -> Result<Self, ConnectionError> {
        if !local(address) {
            return Err(ConnectionError::NonLocal);
        }
        let config = client_config(certificate).map_err(ConnectionError::Identity)?;
        let socket = TcpStream::connect_timeout(&address, TIMEOUT)?;
        configure(&socket)?;
        let connection =
            ClientConnection::new(config, server_name()).map_err(ConnectionError::Tls)?;
        let mut stream = StreamOwned::new(connection, socket);
        // Complete and verify the handshake before releasing the token.
        while stream.conn.is_handshaking() {
            stream.conn.complete_io(&mut stream.sock)?;
        }
        if stream.conn.alpn_protocol() != Some(ALPN) {
            return Err(ConnectionError::Protocol);
        }
        stream.write_all(REQUEST_MAGIC)?;
        stream.write_all(token)?;
        stream.flush()?;
        let mut response = [0; 8];
        stream.read_exact(&mut response)?;
        if &response != ACCEPT_MAGIC {
            return Err(ConnectionError::Protocol);
        }
        Ok(Self { stream })
    }

    pub fn send(&mut self, packet: &[u8]) -> Result<(), ConnectionError> {
        write_frame(&mut self.stream, packet)?;
        Ok(())
    }

    pub fn receive(&mut self) -> Result<Option<Vec<u8>>, ConnectionError> {
        Ok(read_frame(&mut self.stream)?)
    }
}
