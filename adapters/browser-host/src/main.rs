//! Explicitly launched HTTPS room stand. No public bind or plaintext fallback.
mod boards;
mod operator;

use rustls::{ServerConfig, ServerConnection, StreamOwned};
use std::{
    fs,
    io::{self, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use uib_board::{journal::JournaledBoard, runtime::RoomRuntime, session::Role};
use uib_browser_host::Gateway;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_CLIENTS: usize = 16;

fn local(addr: SocketAddr) -> bool {
    match addr.ip() {
        std::net::IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }
    }
}

struct Slot(Arc<AtomicUsize>);
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

struct Prefixed<S> {
    prefix: std::io::Cursor<Vec<u8>>,
    stream: S,
}
impl<S: Read> Read for Prefixed<S> {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        let n = self.prefix.read(b)?;
        if n > 0 {
            Ok(n)
        } else {
            self.stream.read(b)
        }
    }
}
impl<S: Write> Write for Prefixed<S> {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.stream.write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

fn serve(
    socket: TcpStream,
    config: Arc<ServerConfig>,
    gateway: Arc<Gateway>,
    assets: PathBuf,
    boards: Arc<boards::Boards>,
    owner: Option<Arc<operator::Owner>>,
) -> Result<()> {
    socket.set_read_timeout(Some(Duration::from_secs(30)))?;
    socket.set_write_timeout(Some(Duration::from_secs(5)))?;
    socket.set_nodelay(true)?;
    let mut stream = StreamOwned::new(ServerConnection::new(config)?, socket);
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        if header.len() >= 8192 {
            return Err("header limit".into());
        }
        let mut byte = [0];
        stream.read_exact(&mut byte)?;
        header.push(byte[0]);
    }
    let request = std::str::from_utf8(&header)?;
    let line = request.lines().next().ok_or("missing request")?;
    let selected = if line == "GET /room HTTP/1.1" {
        Some(gateway.clone())
    } else if let Some(id) = line
        .strip_prefix("GET /room/")
        .and_then(|s| s.strip_suffix(" HTTP/1.1"))
    {
        boards.get(id)
    } else {
        None
    };
    if let Some(gateway) = selected {
        stream.sock.set_read_timeout(Some(Duration::from_secs(5)))?;
        return gateway
            .serve(
                Prefixed {
                    prefix: io::Cursor::new(header),
                    stream,
                },
                |stream| {
                    stream
                        .stream
                        .sock
                        .set_read_timeout(Some(Duration::from_millis(16)))
                },
            )
            .map_err(|e| format!("{e:?}").into());
    }
    if line.starts_with("POST /operator/") {
        return operator::serve(&mut stream, request, &gateway, owner.as_deref(), &boards);
    }
    let (name, mime) = match line {
        "GET / HTTP/1.1" | "GET /index.html HTTP/1.1" => ("index.html", "text/html; charset=utf-8"),
        "GET /app.js HTTP/1.1" => ("app.js", "text/javascript"),
        "GET /bridge.js HTTP/1.1" => ("bridge.js", "text/javascript"),
        "GET /renderer.js HTTP/1.1" => ("renderer.js", "text/javascript"),
        "GET /storage.js HTTP/1.1" => ("storage.js", "text/javascript"),
        "GET /network.js HTTP/1.1" => ("network.js", "text/javascript"),
        "GET /voice.js HTTP/1.1" => ("voice.js", "text/javascript"),
        "GET /handwriting-model.js HTTP/1.1" => ("handwriting-model.js", "text/javascript"),
        "GET /handwriting-pack.js HTTP/1.1" => ("handwriting-pack.js", "text/javascript"),
        "GET /htr-runtime.js HTTP/1.1" => ("htr-runtime.js", "text/javascript"),
        "GET /ort-wasm-simd-threaded.mjs HTTP/1.1" => {
            ("ort-wasm-simd-threaded.mjs", "text/javascript")
        }
        "GET /ort-wasm-simd-threaded.wasm HTTP/1.1" => {
            ("ort-wasm-simd-threaded.wasm", "application/wasm")
        }
        "GET /style.css HTTP/1.1" => ("style.css", "text/css"),
        "GET /manifest.webmanifest HTTP/1.1" => {
            ("manifest.webmanifest", "application/manifest+json")
        }
        "GET /icon.svg HTTP/1.1" => ("icon.svg", "image/svg+xml"),
        "GET /uib_web.wasm HTTP/1.1" => ("uib_web.wasm", "application/wasm"),
        _ => {
            stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )?;
            return Ok(());
        }
    };
    let body = fs::read(assets.join(name))?;
    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n\r\n",body.len())?;
    stream.write_all(&body)?;
    stream.flush()?;
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() != 7 {
        return Err(
            "usage: uib-browser-host BIND HTTPS_ORIGIN CERT_PEM KEY_PEM JOURNAL ASSETS".into(),
        );
    }
    let addr: SocketAddr = args[1].parse()?;
    if !local(addr) {
        return Err("only explicit private/local bind permitted".into());
    }
    let certs = rustls_pemfile::certs(&mut BufReader::new(fs::File::open(&args[3])?))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(fs::File::open(&args[4])?))?
        .ok_or("missing key")?;
    let config = Arc::new(
        ServerConfig::builder_with_protocol_versions(&[&rustls::version::TLS13])
            .with_no_client_auth()
            .with_single_cert(certs, key)?,
    );
    let room = RoomRuntime::new(
        1,
        JournaledBoard::open(std::path::Path::new(&args[5])).map_err(|e| format!("{e:?}"))?,
    )
    .map_err(|e| format!("{e:?}"))?;
    let gateway = Arc::new(Gateway::new(room, args[2].clone()).map_err(|e| format!("{e:?}"))?);
    let boards = Arc::new(boards::Boards::new(
        PathBuf::from(format!("{}.boards", args[5])),
        args[2].clone(),
    )?);
    let owner = std::env::var_os("UIB_OWNER_KEY_FILE")
        .map(operator::Owner::load)
        .transpose()?
        .map(Arc::new);
    let listener = TcpListener::bind(addr)?;
    let assets = PathBuf::from(&args[6]);
    // Operator issues new invitations on stdin; secrets never enter URLs sent to the server.
    let operator = gateway.clone();
    let origin = args[2].clone();
    std::thread::spawn(move || {
        let mut peer = 0u128;
        eprintln!("Commands: editor / viewer / revoke ID");
        for line in io::stdin().lines().map_while(std::result::Result::ok) {
            let role = match line.trim() {
                "editor" => Role::Editor,
                "viewer" => Role::Viewer,
                cmd => {
                    if let Some(id) = cmd.strip_prefix("revoke ").and_then(|id| id.parse().ok()) {
                        let _ = operator.revoke(id);
                    }
                    continue;
                }
            };
            peer += 1;
            match operator.invite(peer, role) {
                Ok(token) => {
                    let url = format!("{origin}/#pair={token}");
                    println!("peer={peer} {url}");
                    match qrcode::QrCode::new(url.as_bytes()) {
                        Ok(code) => eprintln!(
                            "{}",
                            code.render::<qrcode::render::unicode::Dense1x2>()
                                .quiet_zone(true)
                                .build()
                        ),
                        Err(_) => eprintln!("QR unavailable; use the local invitation link."),
                    }
                }
                Err(e) => eprintln!("invite: {e:?}"),
            }
        }
    });
    eprintln!("HTTPS listening on {}", listener.local_addr()?);
    let slots = Arc::new(AtomicUsize::new(0));
    for socket in listener.incoming() {
        let socket = socket?;
        if !local(socket.peer_addr()?) {
            continue;
        }
        if slots.fetch_add(1, Ordering::AcqRel) >= MAX_CLIENTS {
            slots.fetch_sub(1, Ordering::AcqRel);
            continue;
        }
        let slot = Slot(slots.clone());
        let config = config.clone();
        let gateway = gateway.clone();
        let assets = assets.clone();
        let owner = owner.clone();
        let boards = boards.clone();
        std::thread::spawn(move || {
            let _slot = slot;
            let _ = serve(socket, config, gateway, assets, boards, owner);
        });
    }
    Ok(())
}
