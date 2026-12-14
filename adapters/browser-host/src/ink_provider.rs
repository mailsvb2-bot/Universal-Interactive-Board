//! Optional recognition transport; no board semantics and no public listener.
#[cfg(unix)]
use std::{
    io::{Read, Write},
    os::unix::net::UnixStream,
    sync::Mutex,
    time::{Duration, Instant},
};

#[cfg(unix)]
static SLOT: Mutex<Option<Instant>> = Mutex::new(None);

pub fn available() -> bool {
    #[cfg(unix)]
    {
        std::env::var_os("UIB_EXPERIMENTAL_INK_SOCKET").is_some_and(|p| {
            std::path::Path::new(&p).is_absolute() && std::path::Path::new(&p).exists()
        })
    }
    #[cfg(not(unix))]
    false
}

pub fn recognize(body: &str) -> Option<String> {
    #[cfg(unix)]
    {
        if body.len() < 2 || body.len() > 256_000 {
            return None;
        }
        let mut slot = SLOT.try_lock().ok()?;
        if slot.is_some_and(|t| t.elapsed() < Duration::from_millis(250)) {
            return None;
        }
        *slot = Some(Instant::now());
        let path = std::env::var_os("UIB_EXPERIMENTAL_INK_SOCKET")?;
        if !std::path::Path::new(&path).is_absolute() {
            return None;
        }
        exchange(UnixStream::connect(path).ok()?, body)
    }
    #[cfg(not(unix))]
    {
        let _ = body;
        None
    }
}

#[cfg(unix)]
fn exchange(mut socket: UnixStream, body: &str) -> Option<String> {
    socket
        .set_read_timeout(Some(Duration::from_secs(12)))
        .ok()?;
    socket
        .set_write_timeout(Some(Duration::from_secs(2)))
        .ok()?;
    socket.write_all(&(body.len() as u32).to_be_bytes()).ok()?;
    socket.write_all(body.as_bytes()).ok()?;
    let mut header = [0; 4];
    socket.read_exact(&mut header).ok()?;
    let len = u32::from_be_bytes(header) as usize;
    if !(2..=8192).contains(&len) {
        return None;
    }
    let mut bytes = vec![0; len];
    socket.read_exact(&mut bytes).ok()?;
    String::from_utf8(bytes).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn framed_request_and_response() {
        let (client, mut server) = UnixStream::pair().unwrap();
        let worker = std::thread::spawn(move || {
            let mut size = [0; 4];
            server.read_exact(&mut size).unwrap();
            let mut body = vec![0; u32::from_be_bytes(size) as usize];
            server.read_exact(&mut body).unwrap();
            assert_eq!(body, b"{}");
            let response = br#"{"manual_only":true,"candidates":[]}"#;
            server
                .write_all(&(response.len() as u32).to_be_bytes())
                .unwrap();
            server.write_all(response).unwrap();
        });
        assert_eq!(
            exchange(client, "{}").as_deref(),
            Some(r#"{"manual_only":true,"candidates":[]}"#)
        );
        worker.join().unwrap();
    }

    #[test]
    fn oversized_and_truncated_replies_fail_closed() {
        for size in [8193_u32, 12] {
            let (client, mut server) = UnixStream::pair().unwrap();
            let worker = std::thread::spawn(move || {
                let mut request = [0; 6];
                server.read_exact(&mut request).unwrap();
                server.write_all(&size.to_be_bytes()).unwrap();
            });
            assert_eq!(exchange(client, "{}"), None);
            worker.join().unwrap();
        }
    }
}
