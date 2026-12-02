use std::time::Duration;

use lyo_core::{backup::WebDavUploadSink, CoreError, Result};
use reqwest::{blocking::Client, blocking::Response, Method, StatusCode, Url};

use crate::KoofrCredentials;

pub(super) struct HttpWebDavSink {
    client: Client,
    base: String,
    credentials: KoofrCredentials,
}

impl HttpWebDavSink {
    pub(super) fn new(credentials: KoofrCredentials) -> std::result::Result<Self, String> {
        if credentials.username.trim().is_empty() || credentials.password.is_empty() {
            return Err(String::from("请输入 Koofr 用户名和应用密码"));
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法初始化 Koofr 连接")?;
        Ok(Self {
            client,
            base: String::from("https://app.koofr.net/dav/Koofr"),
            credentials,
        })
    }

    fn url(&self, path: &str) -> Result<Url> {
        Url::parse(&format!("{}{path}", self.base))
            .map_err(|_| CoreError::InvalidInput(String::from("invalid Koofr path")))
    }

    fn request(&self, method: Method, path: &str) -> Result<reqwest::blocking::RequestBuilder> {
        Ok(self
            .client
            .request(method, self.url(path)?)
            .basic_auth(&self.credentials.username, Some(&self.credentials.password)))
    }

    fn send(request: reqwest::blocking::RequestBuilder) -> Result<Response> {
        request
            .send()
            .map_err(|_| CoreError::Io(String::from("Koofr request failed")))
    }

    fn check(response: Response) -> Result<Response> {
        if response.status().is_success() {
            return Ok(response);
        }
        Err(CoreError::InvalidInput(format!(
            "Koofr HTTP {}",
            response.status().as_u16()
        )))
    }

    fn ensure_parent(&self, path: &str) -> Result<()> {
        let parent = path
            .rsplit_once('/')
            .map(|(parent, _)| parent)
            .unwrap_or_default();
        let mut prefix = String::new();
        for part in parent.split('/').filter(|part| !part.is_empty()) {
            prefix.push('/');
            prefix.push_str(part);
            let existing = Self::send(self.request(Method::HEAD, &prefix)?)?;
            if existing.status().is_success() {
                continue;
            }
            let method = Method::from_bytes(b"MKCOL")
                .map_err(|_| CoreError::InvalidInput(String::from("invalid WebDAV method")))?;
            let response = Self::send(self.request(method, &prefix)?)?;
            if response.status() != StatusCode::METHOD_NOT_ALLOWED {
                Self::check(response)?;
            }
        }
        Ok(())
    }
}

impl WebDavUploadSink for HttpWebDavSink {
    fn put_bytes(&mut self, path: &str, bytes: &[u8]) -> Result<()> {
        self.ensure_parent(path)?;
        Self::check(Self::send(
            self.request(Method::PUT, path)?.body(bytes.to_vec()),
        )?)?;
        Ok(())
    }

    fn move_path(&mut self, from: &str, to: &str) -> Result<()> {
        let method = Method::from_bytes(b"MOVE")
            .map_err(|_| CoreError::InvalidInput(String::from("invalid WebDAV method")))?;
        let request = self
            .request(method, from)?
            .header("Destination", self.url(to)?.as_str());
        Self::check(Self::send(request)?)?;
        Ok(())
    }

    fn head_size(&mut self, path: &str) -> Result<u64> {
        let response = Self::check(Self::send(self.request(Method::HEAD, path)?)?)?;
        response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|header| header.to_str().ok())
            .and_then(|text| text.parse().ok())
            .ok_or_else(|| CoreError::Integrity(String::from("missing WebDAV size")))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    #[test]
    // AC-007-05
    fn koofr_http_sink_publishes_to_a_mock_webdav_endpoint() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("mock WebDAV");
        let address = listener.local_addr().expect("listen address");
        let server = std::thread::spawn(move || {
            let mut files = HashMap::<String, Vec<u8>>::new();
            let mut moves = Vec::new();
            for _ in 0..16 {
                let (mut connection, _) = listener.accept().expect("HTTP request");
                connection
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .expect("timeout");
                let mut reader = BufReader::new(&mut connection);
                let mut line = String::new();
                reader.read_line(&mut line).expect("request line");
                let mut tokens = line.split_whitespace();
                let method = String::from(tokens.next().expect("method"));
                let path = String::from(tokens.next().expect("path"));
                let mut destination = None;
                let mut length = 0;
                let mut authenticated = false;
                loop {
                    line.clear();
                    reader.read_line(&mut line).expect("header");
                    if line.trim().is_empty() {
                        break;
                    }
                    let (name, value) = line.trim().split_once(':').expect("header pair");
                    match name.to_ascii_lowercase().as_str() {
                        "content-length" => length = value.trim().parse().expect("body length"),
                        "authorization" => authenticated = value.trim().starts_with("Basic "),
                        "destination" => {
                            destination = Some(Url::parse(value.trim()).expect("destination URL"))
                        }
                        _ => {}
                    }
                }
                assert!(authenticated);
                let mut payload = vec![0; length];
                reader.read_exact(&mut payload).expect("read body");
                let (status, size) = match method.as_str() {
                    "PUT" => {
                        files.insert(path, payload);
                        ("201 Created", 0)
                    }
                    "MOVE" => {
                        let content = files.remove(&path).expect("staged file");
                        let target = String::from(destination.expect("MOVE destination").path());
                        moves.push(target.clone());
                        files.insert(target, content);
                        ("201 Created", 0)
                    }
                    "HEAD" => ("200 OK", files.get(&path).map_or(0, Vec::len)),
                    _ => ("405 Method Not Allowed", 0),
                };
                write!(
                    connection,
                    "HTTP/1.1 {status}\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n"
                )
                .expect("response");
            }
            (files, moves)
        });
        let path = std::env::temp_dir().join(format!("lyo-webdav-{}", std::process::id()));
        let vault = lyo_core::VaultStorage::open_in_memory().expect("vault");
        let snapshot = vault.create_local_snapshot(&path, 1).expect("snapshot");
        let mut sink = HttpWebDavSink::new(KoofrCredentials {
            username: String::from("demo"),
            password: String::from("app-password"),
        })
        .expect("client");
        sink.base = format!("http://{address}/dav/Koofr");
        vault
            .upload_local_snapshot_atomic(&snapshot, "test-device", &mut sink)
            .expect("upload");
        let (files, moves) = server.join().expect("mock server finished");
        let path_prefix = "/dav/Koofr/lyo/backup/devices/test-device/lyo-1.db";
        assert_eq!(
            moves,
            [
                format!("{path_prefix}.sha256"),
                format!("{path_prefix}.zst")
            ]
        );
        assert_eq!(
            files.get(&format!("{path_prefix}.zst")),
            Some(&std::fs::read(snapshot).expect("local snapshot"))
        );
        assert!(vault
            .vault_status()
            .expect("status")
            .last_backup_at
            .is_some());
        std::fs::remove_dir_all(path).expect("cleanup");
    }
}
