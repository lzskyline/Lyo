use std::collections::BTreeMap;
use std::time::Duration;

use lyo_core::sync::{ChannelHealth, PullBatchesOutput, SyncChannel, SyncTransport};
use lyo_core::{CoreError, Result};
use lyo_sync_proto::{
    is_client_version_allowed, HealthStatus, PairRequest, PairResponse, PullResponse, PushRequest,
    SyncBatch,
};
use reqwest::blocking::{Client, Response};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, StatusCode, Url};

const CLIENT_VERSION: &str = "0.1.0";

#[derive(Debug)]
pub(super) struct HttpVpsTransport {
    client: Client,
    base_url: Url,
    workspace_id: String,
    device_id: String,
    token: String,
    read_only: bool,
}

impl HttpVpsTransport {
    pub(super) fn new(
        base_url: &str,
        workspace_id: &str,
        device_id: &str,
        token: &str,
    ) -> Result<Self> {
        validate_vps_url(base_url)?;
        if workspace_id.trim().is_empty() || device_id.trim().is_empty() || token.trim().is_empty()
        {
            return Err(CoreError::InvalidInput(String::from("VPS 同步配置不完整")));
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| CoreError::Io(String::from("无法初始化 VPS 连接")))?;
        let base_url = Url::parse(base_url.trim_end_matches('/'))
            .map_err(|_| CoreError::InvalidInput(String::from("VPS 地址无效")))?;
        Ok(Self {
            client,
            base_url,
            workspace_id: workspace_id.to_owned(),
            device_id: device_id.to_owned(),
            token: token.to_owned(),
            read_only: false,
        })
    }

    pub(super) fn is_read_only(&self) -> bool {
        self.read_only
    }

    pub(super) fn pair_with_vps(
        vps_url: &str,
        pairing_code: &str,
        device_name: &str,
        client_version: &str,
    ) -> Result<PairResponse> {
        validate_vps_url(vps_url)?;
        if pairing_code.trim().is_empty() || device_name.trim().is_empty() {
            return Err(CoreError::InvalidInput(String::from("配对信息不完整")));
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| CoreError::Io(String::from("无法初始化 VPS 连接")))?;
        let url = endpoint(vps_url, "/v1/pair")?;
        let response = client
            .post(url)
            .header(CONTENT_TYPE, "application/json")
            .json(&PairRequest {
                pairing_code: pairing_code.to_owned(),
                device_name: device_name.trim().to_owned(),
                client_version: client_version.to_owned(),
            })
            .send()
            .map_err(|_| CoreError::Io(String::from("VPS 配对请求失败")))?;
        parse_json_response(response, "VPS 配对失败")
    }

    fn request(&self, method: Method, path: &str) -> Result<reqwest::blocking::RequestBuilder> {
        Ok(self
            .client
            .request(method, endpoint(self.base_url.as_str(), path)?)
            .header(AUTHORIZATION, format!("Bearer {}", self.token))
            .header("X-Lyo-Workspace-ID", &self.workspace_id)
            .header("X-Lyo-Device-ID", &self.device_id)
            .header("X-Lyo-Client-Version", CLIENT_VERSION))
    }

    fn check_status(&mut self, response: Response) -> Result<Response> {
        if response.status() == StatusCode::UPGRADE_REQUIRED {
            self.read_only = true;
            return Err(CoreError::InvalidInput(String::from(
                "客户端版本只读，请升级",
            )));
        }
        if response.status().is_success() {
            return Ok(response);
        }
        Err(CoreError::Io(String::from("VPS 请求失败")))
    }
}

impl SyncTransport for HttpVpsTransport {
    fn channel(&self) -> SyncChannel {
        SyncChannel::Vps
    }

    fn health(&mut self) -> Result<ChannelHealth> {
        let response = self
            .request(Method::GET, "/v1/health")?
            .send()
            .map_err(|_| CoreError::Io(String::from("VPS 健康检查失败")))?;
        if response.status() == StatusCode::UPGRADE_REQUIRED {
            self.read_only = true;
            return Ok(ChannelHealth {
                healthy: true,
                read_only: true,
                min_client_version: None,
                detail: String::from("客户端版本只读，请升级"),
            });
        }
        let response = self.check_status(response)?;
        let health: HealthStatus = response
            .json()
            .map_err(|_| CoreError::Io(String::from("VPS 健康响应无效")))?;
        let read_only = !is_client_version_allowed(CLIENT_VERSION, &health.min_client_version);
        self.read_only |= read_only;
        Ok(ChannelHealth {
            healthy: health.ok || self.read_only,
            read_only: self.read_only,
            min_client_version: Some(health.min_client_version),
            detail: health.db_integrity,
        })
    }

    fn put_blob(&mut self, sha256: &str, bytes: &[u8]) -> Result<()> {
        let response = self
            .request(Method::PUT, &format!("/v1/blobs/{sha256}"))?
            .body(bytes.to_vec())
            .send()
            .map_err(|_| CoreError::Io(String::from("VPS blob 上传失败")))?;
        self.check_status(response).map(|_| ())
    }

    fn get_blob(&mut self, sha256: &str) -> Result<Vec<u8>> {
        let response = self.check_status(
            self.request(Method::GET, &format!("/v1/blobs/{sha256}"))?
                .send()
                .map_err(|_| CoreError::Io(String::from("VPS blob 下载失败")))?,
        )?;
        response
            .bytes()
            .map(|bytes| bytes.to_vec())
            .map_err(|_| CoreError::Io(String::from("VPS blob 响应无效")))
    }

    fn push_batch(&mut self, batch: &SyncBatch) -> Result<String> {
        let response = self
            .request(Method::POST, "/v1/sync/push")?
            .header(CONTENT_TYPE, "application/json")
            .json(&PushRequest {
                batch: batch.clone(),
            })
            .send()
            .map_err(|_| CoreError::Io(String::from("VPS 推送失败")))?;
        let response: lyo_sync_proto::PushResponse = self
            .check_status(response)?
            .json()
            .map_err(|_| CoreError::Io(String::from("VPS 推送响应无效")))?;
        Ok(response.seq.to_string())
    }

    fn pull_batches(&mut self, cursors: &BTreeMap<String, String>) -> Result<PullBatchesOutput> {
        let after_seq = cursors
            .values()
            .filter_map(|value| value.parse::<i64>().ok())
            .max()
            .unwrap_or(0);
        let url = format!("/v1/sync/pull?after_seq={after_seq}&limit=500");
        let response = self.check_status(
            self.request(Method::GET, &url)?
                .send()
                .map_err(|_| CoreError::Io(String::from("VPS 拉取失败")))?,
        )?;
        let response: PullResponse = response
            .json()
            .map_err(|_| CoreError::Io(String::from("VPS 拉取响应无效")))?;
        let mut next = cursors.clone();
        for event in &response.events {
            next.insert(String::from("server"), event.seq.to_string());
        }
        Ok(PullBatchesOutput {
            batches: response
                .events
                .into_iter()
                .map(|event| lyo_core::sync::PulledBatch {
                    peer: String::from("server"),
                    cursor: event.seq.to_string(),
                    batch: event.batch,
                })
                .collect(),
            next_cursors: next,
            read_only: self.read_only,
            min_client_version: None,
        })
    }
}

fn validate_vps_url(value: &str) -> Result<()> {
    let parsed = Url::parse(value.trim())
        .map_err(|_| CoreError::InvalidInput(String::from("VPS 地址无效")))?;
    let local_http = parsed.scheme() == "http"
        && matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"));
    if parsed.scheme() != "https" && !local_http {
        return Err(CoreError::InvalidInput(String::from(
            "VPS 地址必须使用 HTTPS 或本地 HTTP",
        )));
    }
    Ok(())
}

fn endpoint(base: &str, path: &str) -> Result<Url> {
    let mut url =
        Url::parse(base).map_err(|_| CoreError::InvalidInput(String::from("VPS 地址无效")))?;
    let base_path = url.path().trim_end_matches('/');
    let (path_only, query) = path
        .split_once('?')
        .map_or((path, None), |(path, query)| (path, Some(query)));
    let suffix = path_only.trim_start_matches('/');
    url.set_path(&format!("{base_path}/{suffix}"));
    url.set_query(query);
    Ok(url)
}

fn parse_json_response<T: serde::de::DeserializeOwned>(
    response: Response,
    message: &str,
) -> Result<T> {
    if !response.status().is_success() {
        return Err(CoreError::Io(String::from(message)));
    }
    response
        .json()
        .map_err(|_| CoreError::Io(String::from(message)))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]

    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    // AC-013-03
    fn vps_url_policy_and_query_endpoint_are_deterministic() {
        assert!(validate_vps_url("https://sync.lyo.local").is_ok());
        assert!(validate_vps_url("http://127.0.0.1:8080").is_ok());
        assert!(validate_vps_url("http://sync.lyo.local").is_err());
        let url = endpoint(
            "https://sync.lyo.local/base",
            "/v1/sync/pull?after_seq=2&limit=10",
        );
        assert!(url.is_ok());
        let url = url.unwrap_or_else(|_| unreachable!());
        assert_eq!(url.path(), "/base/v1/sync/pull");
        assert_eq!(url.query(), Some("after_seq=2&limit=10"));
    }

    #[test]
    // AC-013-03
    fn health_marks_an_allowed_http_response_read_only_when_minimum_is_newer() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("health listener");
        let address = listener.local_addr().expect("health address");
        let body = serde_json::to_string(&serde_json::json!({
            "ok": true,
            "workspace_id": "workspace",
            "latest_seq": 0,
            "device_count": 1,
            "min_client_version": "9.0.0",
            "db_integrity": "ok"
        }))
        .expect("health body");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("health request");
            let mut line = String::new();
            let mut reader = BufReader::new(&mut stream);
            loop {
                line.clear();
                reader.read_line(&mut line).expect("health header");
                if line.trim().is_empty() {
                    break;
                }
            }
            drop(reader);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .expect("health response");
        });
        let mut transport =
            HttpVpsTransport::new(&format!("http://{address}"), "workspace", "device", "token")
                .expect("transport");
        let health = transport.health().expect("health");
        assert!(health.healthy);
        assert!(health.read_only);
        assert_eq!(health.min_client_version.as_deref(), Some("9.0.0"));
        assert!(transport.is_read_only());
        server.join().expect("health server");
    }
}
