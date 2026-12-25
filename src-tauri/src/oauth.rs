//! OAuth sign-in redirect on desktop: a one-shot listener on a loopback port.
//!
//! The browser is sent to `http://localhost:<port>/?code=...&state=...` after the
//! user approved the sign-in. The page cannot reach the app by itself, so the
//! app opens a listener first (`oauth_loopback_start`, which says the port), sends
//! the browser to the sign-in page, and waits (`oauth_loopback_wait`) for the one
//! request that carries `code=` or `error=`. Anything else the browser asks for
//! meanwhile (a favicon) is answered and ignored.
//!
//! Security: the listener is bound to 127.0.0.1 only, serves a single redirect,
//! and is gone afterwards. The code it sees is useless without the PKCE verifier,
//! which never leaves the app.

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct ActiveLoopback {
    listener: Option<TcpListener>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct LoopbackState {
    active: Mutex<Option<ActiveLoopback>>,
}

const PAGE: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>NoteBerg</title>\
<style>body{font:16px system-ui,sans-serif;margin:3rem auto;max-width:28rem;text-align:center}</style></head>\
<body><h2>Signed in</h2><p>You can close this tab and return to NoteBerg.</p></body></html>";

const ERROR_PAGE: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>NoteBerg</title>\
<style>body{font:16px system-ui,sans-serif;margin:3rem auto;max-width:28rem;text-align:center}</style></head>\
<body><h2>Sign-in not completed</h2><p>You can close this tab and return to NoteBerg.</p></body></html>";

/// The path and query of the request line (`GET /?code=1 HTTP/1.1` -> `/?code=1`).
/// Only GET is accepted.
fn request_target(head: &str) -> Option<String> {
    let line = head.lines().next()?;
    let mut parts = line.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    parts.next().map(str::to_owned)
}

/// Does the request carry the outcome of the sign-in?
fn is_redirect(target: &str) -> bool {
    match target.split_once('?') {
        Some((_, query)) => query
            .split('&')
            .any(|pair| pair.starts_with("code=") || pair.starts_with("error=")),
        None => false,
    }
}

fn has_oauth_error(target: &str) -> bool {
    match target.split_once('?') {
        Some((_, query)) => query.split('&').any(|pair| pair.starts_with("error=")),
        None => false,
    }
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Read the head of one request, answer it, and say whether it was the redirect.
fn serve_one(mut stream: TcpStream, port: u16) -> Option<String> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while head.len() < 8192 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => head.extend_from_slice(&buf[..n]),
            Err(_) => break,
        }
    }
    let head = String::from_utf8_lossy(&head);
    match request_target(&head) {
        Some(target) if is_redirect(&target) => {
            let body = if has_oauth_error(&target) { ERROR_PAGE } else { PAGE };
            respond(&mut stream, "200 OK", body);
            Some(format!("http://localhost:{port}{target}"))
        }
        Some(_) => {
            respond(&mut stream, "404 Not Found", "");
            None
        }
        None => {
            respond(&mut stream, "400 Bad Request", "");
            None
        }
    }
}

/// Wait on `listener` for the redirect. Errors are the strings `timeout` and
/// `cancelled`, which the JS side turns into codes.
fn wait_for_redirect(
    listener: TcpListener,
    timeout: Duration,
    cancelled: Arc<AtomicBool>,
) -> Result<String, String> {
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let started = Instant::now();
    loop {
        if cancelled.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        if started.elapsed() >= timeout {
            return Err("timeout".into());
        }
        match listener.accept() {
            Ok((stream, _)) => {
                if let Some(url) = serve_one(stream, port) {
                    return Ok(url);
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => return Err(format!("loopback accept: {e}")),
        }
    }
}

fn start_loopback(state: &LoopbackState) -> Result<u16, String> {
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("loopback bind: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("loopback setup: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("loopback address: {e}"))?
        .port();
    let mut guard = state.active.lock().map_err(|e| e.to_string())?;
    if let Some(prev) = guard.take() {
        prev.cancelled.store(true, Ordering::SeqCst);
    }
    *guard = Some(ActiveLoopback {
        listener: Some(listener),
        cancelled: Arc::new(AtomicBool::new(false)),
    });
    Ok(port)
}

fn take_waiting(state: &LoopbackState) -> Result<(TcpListener, Arc<AtomicBool>), String> {
    let mut guard = state.active.lock().map_err(|e| e.to_string())?;
    let active = guard
        .as_mut()
        .ok_or_else(|| "no sign-in is waiting".to_string())?;
    let listener = active
        .listener
        .take()
        .ok_or_else(|| "no sign-in is waiting".to_string())?;
    Ok((listener, active.cancelled.clone()))
}

fn cancel_loopback(state: &LoopbackState) {
    if let Ok(mut guard) = state.active.lock() {
        if let Some(active) = guard.take() {
            active.cancelled.store(true, Ordering::SeqCst);
        }
    }
}

/// Open the listener on a free port of 127.0.0.1 and say which.
#[tauri::command]
pub fn oauth_loopback_start(
    state: tauri::State<'_, LoopbackState>,
) -> Result<serde_json::Value, String> {
    let port = start_loopback(&state)?;
    Ok(serde_json::json!({ "port": port }))
}

/// Wait for the redirect and return the full address the browser was sent to.
#[tauri::command]
pub async fn oauth_loopback_wait(
    state: tauri::State<'_, LoopbackState>,
    timeout_secs: u64,
) -> Result<String, String> {
    let (listener, cancelled) = take_waiting(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        wait_for_redirect(listener, Duration::from_secs(timeout_secs), cancelled)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stop waiting (the user closed the sign-in dialog).
#[tauri::command]
pub fn oauth_loopback_cancel(state: tauri::State<'_, LoopbackState>) {
    cancel_loopback(&state);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listener() -> (TcpListener, u16) {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        l.set_nonblocking(true).unwrap();
        let port = l.local_addr().unwrap().port();
        (l, port)
    }

    fn get(port: u16, target: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
            .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    #[test]
    fn reads_the_target_of_a_get_request_only() {
        assert_eq!(
            request_target("GET /?code=1&state=2 HTTP/1.1\r\nHost: x\r\n\r\n").as_deref(),
            Some("/?code=1&state=2")
        );
        assert_eq!(request_target("POST /?code=1 HTTP/1.1\r\n\r\n"), None);
        assert_eq!(request_target(""), None);
    }

    #[test]
    fn recognises_the_redirect_by_code_or_error() {
        assert!(is_redirect("/?code=abc&state=s"));
        assert!(is_redirect("/?state=s&error=access_denied"));
        assert!(!is_redirect("/favicon.ico"));
        assert!(!is_redirect("/?state=s"));
        assert!(!is_redirect("/?xcode=1"));
    }

    #[test]
    fn returns_the_full_address_of_the_redirect_and_shows_a_page() {
        let (l, port) = listener();
        let handle = std::thread::spawn(move || {
            wait_for_redirect(l, Duration::from_secs(5), Arc::new(AtomicBool::new(false)))
        });
        let page = get(port, "/?code=abc%2B1&state=xyz");
        assert!(page.starts_with("HTTP/1.1 200 OK"));
        assert!(page.contains("close this tab"));
        let url = handle.join().unwrap().unwrap();
        assert_eq!(url, format!("http://localhost:{port}/?code=abc%2B1&state=xyz"));
    }

    #[test]
    fn answers_and_ignores_other_requests_before_the_redirect() {
        let (l, port) = listener();
        let handle = std::thread::spawn(move || {
            wait_for_redirect(l, Duration::from_secs(5), Arc::new(AtomicBool::new(false)))
        });
        assert!(get(port, "/favicon.ico").starts_with("HTTP/1.1 404"));
        get(port, "/?error=access_denied&state=s");
        let url = handle.join().unwrap().unwrap();
        assert!(url.contains("error=access_denied"));
    }

    #[test]
    fn gives_up_with_timeout() {
        let (l, _) = listener();
        let result = wait_for_redirect(
            l,
            Duration::from_millis(150),
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(result, Err("timeout".to_string()));
    }

    #[test]
    fn stops_with_cancelled_when_cancelled() {
        let (l, _) = listener();
        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = cancelled.clone();
        let handle =
            std::thread::spawn(move || wait_for_redirect(l, Duration::from_secs(10), flag));
        std::thread::sleep(Duration::from_millis(100));
        cancelled.store(true, Ordering::SeqCst);
        assert_eq!(handle.join().unwrap(), Err("cancelled".to_string()));
    }

    #[test]
    fn is_bound_to_loopback_only() {
        let (l, _) = listener();
        assert!(l.local_addr().unwrap().ip().is_loopback());
    }

    #[test]
    fn shows_error_page_when_oauth_redirect_has_error() {
        let (l, port) = listener();
        let handle = std::thread::spawn(move || {
            wait_for_redirect(l, Duration::from_secs(5), Arc::new(AtomicBool::new(false)))
        });
        let page = get(port, "/?error=access_denied&state=s");
        assert!(page.starts_with("HTTP/1.1 200 OK"));
        assert!(page.contains("Sign-in not completed"));
        assert!(!page.contains("Signed in"));
        let url = handle.join().unwrap().unwrap();
        assert!(url.contains("error=access_denied"));
    }

    #[test]
    fn restarting_loopback_does_not_clear_previous_session_cancellation() {
        let state = LoopbackState::default();
        let _port1 = start_loopback(&state).unwrap();
        let (l1, c1) = take_waiting(&state).unwrap();
        let handle =
            std::thread::spawn(move || wait_for_redirect(l1, Duration::from_secs(10), c1));
        cancel_loopback(&state);
        // Immediately starting a second session must not un-cancel the first
        let _port2 = start_loopback(&state).unwrap();
        let (_l2, c2) = take_waiting(&state).unwrap();
        assert!(!c2.load(Ordering::SeqCst));
        assert_eq!(handle.join().unwrap(), Err("cancelled".to_string()));
    }
}
