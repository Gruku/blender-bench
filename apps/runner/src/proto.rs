// User intent: the wire format hub and agent share to carry Eval Lab's HTTP calls over one WebSocket.
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};

/// Header Eval Lab and the console already use for runner auth.
pub const TOKEN_HEADER: &str = "x-blender-bench-token";

/// The agent's version, sent on /connect. Agents 0.2.0+ send it; the hub only sends control frames
/// (like the update nudge) to agents that do, since 0.1.x would log every one as a bad frame.
pub const VERSION_HEADER: &str = "x-bench-runner-version";

/// Hub -> agent control frame `{"type":"update_available"}`: check for an update now.
pub const UPDATE_AVAILABLE: &str = "update_available";

pub fn update_available_frame() -> String {
    serde_json::json!({ "type": UPDATE_AVAILABLE }).to_string()
}

/// Hub -> agent control frame `{"type":"caps","stream_upload":true}`, the first frame on a session: this hub
/// accepts large response bodies as a separate `POST {hub}/resp/{id}` upload. An old hub never sends it.
pub const CAPS: &str = "caps";
pub const STREAM_UPLOAD: &str = "stream_upload";

pub fn caps_frame() -> String {
    serde_json::json!({ "type": CAPS, STREAM_UPLOAD: true }).to_string()
}

/// Sent by the agent on /connect: comma-separated capabilities (`stream_upload`). The hub sends the caps
/// frame only to agents that declare it (older agents would log it as a bad frame), and reports it in
/// /api/runners so the sync engine knows bulk downloads through the hub won't block the runner's WebSocket.
pub const CAPS_HEADER: &str = "x-bench-runner-caps";

/// Bodies above this (or of unknown length) go over the reverse upload when the hub supports it.
pub const STREAM_THRESHOLD: u64 = 1 << 20;

/// The `type` of a control frame. Control frames are small JSON objects with a "type"; relay frames never have one.
pub fn control_type(text: &str) -> Option<String> {
    if text.len() >= 256 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    Some(v.get("type")?.as_str()?.to_owned())
}

/// Request headers worth relaying; everything else (auth, hop-by-hop) is dropped.
pub const REQUEST_HEADERS: &[&str] = &["content-type", "accept", "range"];
pub const RESPONSE_HEADERS: &[&str] = &[
    "content-type",
    "content-disposition",
    "content-range",
    "accept-ranges",
    "cache-control",
    "etag",
    "last-modified",
];

#[derive(Debug, Serialize, Deserialize)]
pub struct RelayRequest {
    pub id: u64,
    pub method: String,
    /// Path plus query, always starting with '/'.
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RelayResponse {
    pub id: u64,
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// Base64 body; empty when `stream` is set.
    #[serde(default)]
    pub body: String,
    /// The body follows as `POST {hub}/resp/{id}`. Only sent to a hub that advertised `stream_upload`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stream: bool,
}

pub fn encode(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

pub fn decode(text: &str) -> Vec<u8> {
    B64.decode(text).unwrap_or_default()
}

/// Comparison whose time doesn't depend on where the strings differ.
pub fn token_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// "1.2.10" > "1.2.9"; non-numeric parts count as 0.
pub fn version_newer(candidate: &str, current: &str) -> bool {
    let parse = |v: &str| -> Vec<u64> { v.split('.').map(|p| p.parse().unwrap_or(0)).collect() };
    parse(candidate) > parse(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_numerically() {
        assert!(version_newer("0.1.10", "0.1.9"));
        assert!(!version_newer("0.1.0", "0.1.0"));
        assert!(!version_newer("0.0.9", "0.1.0"));
    }

    #[test]
    fn control_frames_and_stream_flag() {
        assert_eq!(control_type(&caps_frame()).as_deref(), Some(CAPS));
        assert_eq!(control_type(&update_available_frame()).as_deref(), Some(UPDATE_AVAILABLE));
        assert_eq!(control_type(r#"{"id":1,"method":"GET","path":"/","headers":[],"body":""}"#), None);
        assert_eq!(control_type("not json"), None);
        // Inline responses keep the v1 shape (no "stream" key) so an old hub parses them.
        let inline = RelayResponse { id: 1, status: 200, headers: vec![], body: "eA==".into(), stream: false };
        let v = serde_json::to_value(&inline).unwrap();
        assert!(v.get("stream").is_none() && v["body"] == "eA==");
        let head: RelayResponse = serde_json::from_str(r#"{"id":2,"status":200,"headers":[],"stream":true}"#).unwrap();
        assert!(head.stream && head.body.is_empty());
    }

    #[test]
    fn token_eq_works() {
        assert!(token_eq("abc", "abc"));
        assert!(!token_eq("abc", "abd"));
        assert!(!token_eq("abc", "ab"));
    }
}
