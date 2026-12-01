//! Binary framing for PTY bytes between a host connection and the WebView.
//!
//! JSON encodes a byte as a decimal array element (`[27,91,…]`): roughly 3.5x
//! the payload, parsed into a JS array before it can become a `Uint8Array`.
//! Output and checkpoint chunks therefore travel as raw records; every other
//! event stays JSON. The TypeScript side lives in `src/lib/ui-frames.ts`.
//!
//! Downstream message (host → UI): one or more records, each
//!   `u32 LE length` + `u8 kind` + `u8 session id length` + session id +
//!   kind 1 (output): `u32 LE start_seq low` + `u32 LE start_seq high` + bytes
//!   kind 2 (checkpoint chunk): bytes
//!
//! Upstream request (UI → host): exactly one body
//!   `u8 kind` + `u8 session id length` + session id +
//!   kind 1 (input): `u32 LE lease low` + `u32 LE lease high` + bytes
//!   kind 2 (checkpoint chunk): bytes

use crate::remote_protocol::{EventBody, RequestBody};
use serde_bytes::ByteBuf;

const KIND_OUTPUT: u8 = 1;
const KIND_CHECKPOINT: u8 = 2;

/// Append `event` to a downstream message when it is a byte-carrying event.
/// Returns false (leaving `out` untouched) for events that stay JSON.
pub fn encode_event(event: &EventBody, out: &mut Vec<u8>) -> bool {
    let (kind, session_id, start_seq, bytes) = match event {
        EventBody::Output {
            session_id,
            start_seq,
            bytes,
        } => (KIND_OUTPUT, session_id, Some(*start_seq), bytes),
        EventBody::CheckpointChunk { session_id, bytes } => {
            (KIND_CHECKPOINT, session_id, None, bytes)
        }
        _ => return false,
    };
    let session = session_id.as_bytes();
    if session.len() > u8::MAX as usize {
        return false;
    }
    let header = 2 + session.len() + if start_seq.is_some() { 8 } else { 0 };
    let len = header + bytes.len();
    out.reserve(4 + len);
    out.extend_from_slice(&(len as u32).to_le_bytes());
    out.push(kind);
    out.push(session.len() as u8);
    out.extend_from_slice(session);
    if let Some(seq) = start_seq {
        push_u64(out, seq);
    }
    out.extend_from_slice(bytes);
    true
}

/// Decode one upstream request body.
pub fn decode_request(body: &[u8]) -> Result<RequestBody, String> {
    let (&kind, rest) = body.split_first().ok_or("empty binary request")?;
    let (&session_len, rest) = rest.split_first().ok_or("truncated binary request")?;
    let session_len = session_len as usize;
    if rest.len() < session_len {
        return Err("truncated session id".into());
    }
    let session_id = std::str::from_utf8(&rest[..session_len])
        .map_err(|_| "session id is not UTF-8".to_string())?
        .to_string();
    let rest = &rest[session_len..];
    match kind {
        KIND_OUTPUT => {
            if rest.len() < 8 {
                return Err("truncated lease epoch".into());
            }
            let lease_epoch = read_u64(&rest[..8]);
            Ok(RequestBody::Input {
                session_id,
                lease_epoch,
                bytes: ByteBuf::from(rest[8..].to_vec()),
            })
        }
        KIND_CHECKPOINT => Ok(RequestBody::CheckpointChunk {
            session_id,
            bytes: ByteBuf::from(rest.to_vec()),
        }),
        other => Err(format!("unknown binary request kind {other}")),
    }
}

fn push_u64(out: &mut Vec<u8>, value: u64) {
    out.extend_from_slice(&(value as u32).to_le_bytes());
    out.extend_from_slice(&((value >> 32) as u32).to_le_bytes());
}

fn read_u64(bytes: &[u8]) -> u64 {
    let low = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
    let high = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as u64;
    low | (high << 32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_and_checkpoint_records_concatenate() {
        let mut out = Vec::new();
        assert!(encode_event(
            &EventBody::Output {
                session_id: "s".into(),
                start_seq: (1u64 << 32) + 7,
                bytes: ByteBuf::from(b"\x1b[0mhi".to_vec()),
            },
            &mut out,
        ));
        assert!(encode_event(
            &EventBody::CheckpointChunk {
                session_id: "s".into(),
                bytes: ByteBuf::from(b"screen".to_vec()),
            },
            &mut out,
        ));
        assert!(!encode_event(
            &EventBody::ReplayEnd {
                session_id: "s".into(),
                next_seq: 1,
            },
            &mut out,
        ));
        let first_len = u32::from_le_bytes(out[..4].try_into().unwrap()) as usize;
        assert_eq!(first_len, 2 + 1 + 8 + 6);
        assert_eq!(out[4], KIND_OUTPUT);
        assert_eq!(read_u64(&out[7..15]), (1u64 << 32) + 7);
        assert_eq!(&out[15..21], b"\x1b[0mhi");
        let second = &out[4 + first_len..];
        assert_eq!(second[4], KIND_CHECKPOINT);
        assert_eq!(&second[7..], b"screen");
    }

    #[test]
    fn upstream_requests_round_trip_and_reject_truncation() {
        let mut body = vec![KIND_OUTPUT, 3];
        body.extend_from_slice(b"abc");
        push_u64(&mut body, 42);
        body.extend_from_slice("中".as_bytes());
        assert_eq!(
            decode_request(&body).unwrap(),
            RequestBody::Input {
                session_id: "abc".into(),
                lease_epoch: 42,
                bytes: ByteBuf::from("中".as_bytes().to_vec()),
            }
        );
        assert!(decode_request(&body[..5]).is_err());
        assert!(decode_request(&[9, 0]).is_err());
        assert!(decode_request(&[]).is_err());
    }
}
