//! Explicit owner authentication for the existing invitation authority.
//! The key is configured locally and never included in the public assets.
use crate::Result;
use ring::hmac;
use std::{
    ffi::OsString,
    fs,
    io::Write,
    sync::Mutex,
    time::{Duration, Instant},
};
use uib_board::session::Role;
use uib_browser_host::Gateway;

pub struct Owner {
    verifier: hmac::Key,
    tag: hmac::Tag,
    attempts: Mutex<(Instant, u32)>,
}
impl Owner {
    pub fn load(path: OsString) -> Result<Self> {
        let key = fs::read_to_string(path)?;
        let key = key.trim();
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("owner key must be 32 random bytes in hex".into());
        }
        let verifier = hmac::Key::generate(hmac::HMAC_SHA256, &ring::rand::SystemRandom::new())
            .map_err(|_| "owner verifier random failure")?;
        let tag = hmac::sign(&verifier, key.as_bytes());
        Ok(Self {
            verifier,
            tag,
            attempts: Mutex::new((Instant::now(), 0)),
        })
    }
    fn authorize(&self, key: &str) -> bool {
        if key.len() != 64 {
            return false;
        }
        hmac::verify(&self.verifier, key.as_bytes(), self.tag.as_ref()).is_ok()
    }
    fn permit(&self) -> bool {
        let Ok(mut a) = self.attempts.lock() else {
            return false;
        };
        if a.0.elapsed() >= Duration::from_secs(60) {
            *a = (Instant::now(), 0);
        }
        if a.1 >= 30 {
            return false;
        }
        a.1 += 1;
        true
    }
}
fn respond(stream: &mut impl Write, status: &str, body: &str, mime: &str) -> Result<()> {
    write!(stream,"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\r\n",body.len())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()?;
    Ok(())
}
pub fn serve(
    stream: &mut impl Write,
    request: &str,
    gateway: &Gateway,
    owner: Option<&Owner>,
    boards: &crate::boards::Boards,
) -> Result<()> {
    let mut origin = None;
    let mut authorization = None;
    let mut length = None;
    let mut lines = request.lines();
    let path = lines.next().and_then(|s| s.strip_prefix("POST ")).and_then(|s| s.strip_suffix(" HTTP/1.1")).unwrap_or("");
    let create = path == "/operator/board";
    let guest = path.strip_prefix("/operator/board/").and_then(|s| s.split_once('/'));
    let role = match guest.map(|(_, role)| role).unwrap_or(path) {
        "editor" | "/operator/invite/editor" | "/operator/board" => Role::Editor,
        "viewer" | "/operator/invite/viewer" => Role::Viewer,
        _ => return respond(stream, "404 Not Found", "", "text/plain"),
    };
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return respond(stream, "400 Bad Request", "", "text/plain");
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("origin") {
            if origin.replace(value).is_some() {
                return respond(stream, "400 Bad Request", "", "text/plain");
            }
        } else if name.eq_ignore_ascii_case("authorization") {
            if authorization.replace(value).is_some() {
                return respond(stream, "400 Bad Request", "", "text/plain");
            }
        } else if name.eq_ignore_ascii_case("content-length") {
            if length.replace(value).is_some() {
                return respond(stream, "400 Bad Request", "", "text/plain");
            }
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return respond(stream, "400 Bad Request", "", "text/plain");
        }
    }
    if origin != Some(gateway.origin()) || length.is_some_and(|v| v != "0") {
        return respond(stream, "403 Forbidden", "", "text/plain");
    }
    if create {
        let Ok((id, owner, board)) = boards.create() else {
            return respond(stream, "429 Too Many Requests", "", "text/plain");
        };
        let Ok(url) = boards.invitation(&id, &board, Role::Editor) else {
            return respond(stream, "503 Service Unavailable", "", "text/plain");
        };
        let token = url.rsplit_once("#").ok_or("token")?.1;
        let token = token.split_once("&pair=").ok_or("token")?.1;
        let body = format!(r#"{{"board":"{id}","owner":"{owner}","token":"{token}"}}"#);
        return respond(stream, "200 OK", &body, "application/json");
    }
    if let Some((id, _)) = guest {
        let Some(board) = authorization.and_then(|v| v.strip_prefix("Bearer ")).and_then(|key| boards.authorized(id, key)) else {
            return respond(stream, "401 Unauthorized", "", "text/plain");
        };
        let Ok(url) = boards.invitation(id, &board, role) else {
            return respond(stream, "429 Too Many Requests", "", "text/plain");
        };
        return qr(stream, &url);
    }
    let Some(owner) = owner else {
        return respond(stream, "503 Service Unavailable", "", "text/plain");
    };
    let Some(key) = authorization.and_then(|v| v.strip_prefix("Bearer ")) else {
        return respond(stream, "401 Unauthorized", "", "text/plain");
    };
    if !owner.authorize(key) {
        return respond(stream, "401 Unauthorized", "", "text/plain");
    }
    if !owner.permit() {
        return respond(stream, "429 Too Many Requests", "", "text/plain");
    }
    let Ok(url) = gateway.browser_invitation(role) else {
        return respond(stream, "429 Too Many Requests", "", "text/plain");
    };
    qr(stream, &url)
}
fn qr(stream: &mut impl Write, url: &str) -> Result<()> {
    let code = qrcode::QrCode::new(url.as_bytes())?;
    // Return a bounded matrix, not HTML or a remotely hosted QR image.
    let width = code.width();
    let modules: String = code
        .to_colors()
        .iter()
        .map(|c| if *c == qrcode::Color::Dark { '1' } else { '0' })
        .collect();
    // Gateway accepts only an HTTPS origin. Escape JSON metacharacters.
    let url = url.replace('\\', "\\\\").replace('"', "\\\"");
    let body = format!(r#"{{"url":"{url}","width":{width},"modules":"{modules}","ttl":120}}"#);
    respond(stream, "200 OK", &body, "application/json")
}
