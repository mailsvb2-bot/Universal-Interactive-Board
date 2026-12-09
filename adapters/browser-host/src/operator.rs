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
    respond_cookie(stream, status, body, mime, None)
}

fn respond_cookie(
    stream: &mut impl Write,
    status: &str,
    body: &str,
    mime: &str,
    cookie: Option<&str>,
) -> Result<()> {
    write!(stream,"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n",body.len())?;
    if let Some(cookie) = cookie {
        write!(stream, "Set-Cookie: {cookie}\r\n")?;
    }
    stream.write_all(b"\r\n")?;
    stream.write_all(body.as_bytes())?;
    stream.flush()?;
    Ok(())
}

fn credential<'a>(cookies: Option<&'a str>, name: &str) -> Option<&'a str> {
    let mut values = cookies?
        .split(';')
        .filter_map(|part| part.trim().split_once('='))
        .filter(|(key, _)| *key == name)
        .map(|(_, value)| value);
    let value = values.next()?;
    (values.next().is_none() && crate::boards::valid(value)).then_some(value)
}

fn cookie(name: &str, value: &str, id: &str, max_age: u64) -> String {
    format!("{name}={value}; Path=/operator/board/{id}/; Max-Age={max_age}; Secure; HttpOnly; SameSite=Strict")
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
    let mut cookies = None;
    let mut length = None;
    let mut lines = request.lines();
    let path = lines
        .next()
        .and_then(|s| s.strip_prefix("POST "))
        .and_then(|s| s.strip_suffix(" HTTP/1.1"))
        .unwrap_or("");
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return respond(stream, "400 Bad Request", "", "text/plain");
        };
        let value = value.trim();
        let duplicate = if name.eq_ignore_ascii_case("origin") {
            origin.replace(value).is_some()
        } else if name.eq_ignore_ascii_case("authorization") {
            authorization.replace(value).is_some()
        } else if name.eq_ignore_ascii_case("cookie") {
            cookies.replace(value).is_some()
        } else if name.eq_ignore_ascii_case("content-length") {
            length.replace(value).is_some()
        } else {
            name.eq_ignore_ascii_case("transfer-encoding")
        };
        if duplicate {
            return respond(stream, "400 Bad Request", "", "text/plain");
        }
    }
    if origin != Some(gateway.origin()) || length.is_some_and(|v| v != "0") {
        return respond(stream, "403 Forbidden", "", "text/plain");
    }
    if path == "/operator/board" {
        let Ok((id, owner, board)) = boards.create() else {
            return respond(stream, "429 Too Many Requests", "", "text/plain");
        };
        let token = board
            .invite(1, Role::Editor)
            .map_err(|e| format!("{e:?}"))?;
        let (url, peer) = boards.invitation(&id, &board, Role::Editor)?;
        let body = format!(
            r#"{{"board":"{id}","token":"{token}","invite":{}}}"#,
            board_qr_payload(&url, peer)?
        );
        return respond_cookie(
            stream,
            "200 OK",
            &body,
            "application/json",
            Some(&cookie("uib_owner", &owner, &id, 30 * 24 * 3600)),
        );
    }
    if let Some((id, action)) = path
        .strip_prefix("/operator/board/")
        .and_then(|s| s.split_once('/'))
    {
        if action == "join" || action == "resume" {
            let Some(board) = boards.get(id) else {
                return respond(stream, "401 Unauthorized", "", "text/plain");
            };
            if action == "join" {
                let Some((device, token)) = authorization
                    .and_then(|v| v.strip_prefix("Bearer "))
                    .and_then(|key| board.browser_claim(key).ok())
                else {
                    return respond(stream, "401 Unauthorized", "", "text/plain");
                };
                return respond_cookie(
                    stream,
                    "200 OK",
                    &format!(r#"{{"token":"{token}"}}"#),
                    "application/json",
                    Some(&cookie("uib_device", &device, id, 3600)),
                );
            }
            let Some(token) =
                credential(cookies, "uib_device").and_then(|key| board.browser_resume(key).ok())
            else {
                return respond(stream, "401 Unauthorized", "", "text/plain");
            };
            return respond(
                stream,
                "200 OK",
                &format!(r#"{{"token":"{token}"}}"#),
                "application/json",
            );
        }
        let Some(board) =
            credential(cookies, "uib_owner").and_then(|key| boards.authorized(id, key))
        else {
            return respond(stream, "401 Unauthorized", "", "text/plain");
        };
        match action {
            "editor" | "viewer" => {
                let role = if action == "editor" {
                    Role::Editor
                } else {
                    Role::Viewer
                };
                let Ok((url, peer)) = boards.invitation(id, &board, role) else {
                    return respond(stream, "429 Too Many Requests", "", "text/plain");
                };
                return respond(
                    stream,
                    "200 OK",
                    &board_qr_payload(&url, peer)?,
                    "application/json",
                );
            }
            "connect" => {
                let token = board
                    .invite(1, Role::Editor)
                    .map_err(|e| format!("{e:?}"))?;
                return respond(
                    stream,
                    "200 OK",
                    &format!(r#"{{"token":"{token}"}}"#),
                    "application/json",
                );
            }
            "participants" => {
                let peers = board.managed_participants().map_err(|e| format!("{e:?}"))?;
                let list = peers
                    .iter()
                    .map(|(id, role, online, ready)| {
                        let role = if *role == Role::Editor {
                            "editor"
                        } else {
                            "viewer"
                        };
                        format!(
                            r#"{{"id":"{id}","role":"{role}","online":{online},"ready":{ready}}}"#
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                return respond(
                    stream,
                    "200 OK",
                    &format!(r#"{{"participants":[{list}]}}"#),
                    "application/json",
                );
            }
            _ => {
                if let Some(peer) = action
                    .strip_prefix("revoke/")
                    .and_then(|s| s.parse::<u128>().ok())
                    .filter(|peer| *peer != 1 && *peer != 0)
                {
                    board.revoke(peer).map_err(|e| format!("{e:?}"))?;
                    return respond(stream, "200 OK", "{}", "application/json");
                }
                return respond(stream, "404 Not Found", "", "text/plain");
            }
        }
    }
    let role = match path {
        "/operator/invite/editor" => Role::Editor,
        "/operator/invite/viewer" => Role::Viewer,
        _ => return respond(stream, "404 Not Found", "", "text/plain"),
    };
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
    respond(stream, "200 OK", &qr_payload(&url)?, "application/json")
}

fn qr_payload(url: &str) -> Result<String> {
    let code = qrcode::QrCode::new(url.as_bytes())?;
    let width = code.width();
    let modules: String = code
        .to_colors()
        .iter()
        .map(|c| if *c == qrcode::Color::Dark { '1' } else { '0' })
        .collect();
    let url = url.replace('\\', "\\\\").replace('"', "\\\"");
    Ok(format!(
        r#"{{"url":"{url}","width":{width},"modules":"{modules}","ttl":120}}"#
    ))
}

fn board_qr_payload(url: &str, peer: u128) -> Result<String> {
    let payload = qr_payload(url)?;
    Ok(format!(
        r#"{{"peer":"{peer}",{}"#,
        payload.strip_prefix('{').ok_or("QR payload")?
    ))
}
