//! Blob encoding for the `blobs` table ("Concepts and data model" → limits,
//! "Performance" → blobs compressed above 1 KB).
//!
//! Content above [`COMPRESS_THRESHOLD`] bytes is stored as raw deflate when
//! that makes it smaller; everything else is stored as its UTF-8 bytes. The
//! functions are synchronous so the writer can call them inside its commit
//! transaction.

use miniz_oxide::deflate::compress_to_vec;
use miniz_oxide::inflate::decompress_to_vec_with_limit;

use crate::error::FolliaError;

/// Content longer than this many bytes is a candidate for compression.
pub const COMPRESS_THRESHOLD: usize = 1024;

/// Upper bound on a decoded blob. Files are capped at 4 MB, so anything
/// larger is a corrupt or hostile blob, not a file.
pub const MAX_DECODED_BYTES: usize = 8 * 1024 * 1024;

/// Deflate level: miniz's default balance of speed and size.
const DEFLATE_LEVEL: u8 = 6;

/// The bytes to store for a blob, and whether they are compressed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedBlob {
    pub bytes: Vec<u8>,
    pub compressed: bool,
}

/// Encodes content for storage: raw deflate when the content is longer than
/// [`COMPRESS_THRESHOLD`] and compression actually makes it smaller,
/// otherwise the UTF-8 bytes unchanged.
pub fn encode_blob(content: &str) -> EncodedBlob {
    let raw = content.as_bytes();
    if raw.len() > COMPRESS_THRESHOLD {
        let deflated = compress_to_vec(raw, DEFLATE_LEVEL);
        if deflated.len() < raw.len() {
            return EncodedBlob {
                bytes: deflated,
                compressed: true,
            };
        }
    }
    EncodedBlob {
        bytes: raw.to_vec(),
        compressed: false,
    }
}

/// Decodes stored blob bytes back into the original content.
pub fn decode_blob(bytes: &[u8], compressed: bool) -> Result<String, FolliaError> {
    let raw = if compressed {
        decompress_to_vec_with_limit(bytes, MAX_DECODED_BYTES)
            .map_err(|_| FolliaError::invalid("stored blob is not valid deflate data"))?
    } else {
        bytes.to_vec()
    };
    String::from_utf8(raw).map_err(|_| FolliaError::invalid("stored blob is not valid UTF-8"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_content_is_stored_raw() {
        let blob = encode_blob("hello");
        assert_eq!(
            blob,
            EncodedBlob {
                bytes: b"hello".to_vec(),
                compressed: false
            }
        );
        assert_eq!(decode_blob(&blob.bytes, blob.compressed).unwrap(), "hello");
    }

    #[test]
    fn threshold_is_exclusive() {
        let at_threshold = "a".repeat(COMPRESS_THRESHOLD);
        assert!(!encode_blob(&at_threshold).compressed);

        let above = "a".repeat(COMPRESS_THRESHOLD + 1);
        let blob = encode_blob(&above);
        assert!(blob.compressed);
        assert!(blob.bytes.len() < above.len());
        assert_eq!(decode_blob(&blob.bytes, true).unwrap(), above);
    }

    #[test]
    fn round_trips_non_ascii_text() {
        let text = "Ciao, mondo! Così è la follia. 日本語のテキスト 🎻\n".repeat(100);
        let blob = encode_blob(&text);
        assert!(blob.compressed);
        assert_eq!(decode_blob(&blob.bytes, blob.compressed).unwrap(), text);
    }

    /// Valid UTF-8 whose bytes are spread almost evenly over every value
    /// UTF-8 allows, so deflate cannot make it smaller. Characters are drawn
    /// with weights 128 : 30 : 16 : 5 for 1- to 4-byte encodings, which gives
    /// each possible byte value about the same frequency.
    fn high_entropy_text(min_bytes: usize) -> String {
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = move |bound: u32| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % u64::from(bound)) as u32
        };
        let mut text = String::new();
        while text.len() < min_bytes {
            let pick = next(179);
            let (low, high) = match pick {
                0..128 => (0, 0x80),
                128..158 => (0x80, 0x800),
                158..174 => (0x800, 0x10000),
                _ => (0x10000, 0x110000),
            };
            if let Some(ch) = char::from_u32(low + next(high - low)) {
                text.push(ch);
            }
        }
        text
    }

    #[test]
    fn incompressible_content_stays_raw() {
        let text = high_entropy_text(4096);
        let blob = encode_blob(&text);
        assert!(!blob.compressed);
        assert_eq!(blob.bytes, text.as_bytes());
        assert_eq!(decode_blob(&blob.bytes, blob.compressed).unwrap(), text);
    }

    #[test]
    fn corrupt_blobs_are_errors() {
        assert_eq!(
            decode_blob(&[0xff, 0xfe], false).unwrap_err().code(),
            "invalid"
        );
        assert_eq!(
            decode_blob(&[0xff; 16], true).unwrap_err().code(),
            "invalid"
        );
    }
}
