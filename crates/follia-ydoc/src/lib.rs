//! Live co-editing documents (spec "Live co-editing (Yjs)"), as pure
//! functions over encoded Yjs state.
//!
//! The writer keeps a session's document as one encoded state (an update in
//! Yjs's v1 format that recreates the whole document) plus the updates
//! received since. Every function here decodes what it needs into a fresh
//! `yrs` document, works on it, and encodes the result again: nothing is
//! kept between calls.
//!
//! A document holds the file as one text type named [`TEXT_NAME`]. Offsets
//! are counted in UTF-16 code units, like JavaScript strings and the `yjs`
//! package the editor uses, so positions mean the same on both sides.

use yrs::updates::decoder::Decode;
use yrs::{
    ClientID, Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update,
};

/// The name of the text type holding the file, in every session document.
pub const TEXT_NAME: &str = "content";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum YdocError {
    /// The bytes are not a Yjs v1 update (or the framing around them is wrong).
    #[error("not a valid Yjs update: {0}")]
    Malformed(String),
    /// The update decoded but could not be integrated into the document.
    #[error("the update could not be applied: {0}")]
    Rejected(String),
}

/// A document after updates were applied: its encoded state and the size of
/// its text in UTF-8 bytes (what the file would weigh once saved).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    pub state: Vec<u8>,
    pub text_bytes: usize,
}

/// A new document whose text is `text`, encoded as its full state. Only the
/// writer seeds a session (the spec's handoff), with a random client id.
pub fn seed(text: &str) -> Vec<u8> {
    seed_doc(new_doc(Options::default()), text)
}

/// [`seed`] with a fixed client id, so tests get the same bytes every time.
pub fn seed_with_client_id(text: &str, client_id: u64) -> Vec<u8> {
    seed_doc(
        new_doc(Options::with_client_id(ClientID::new(client_id))),
        text,
    )
}

fn seed_doc(doc: Doc, text: &str) -> Vec<u8> {
    let content = doc.get_or_insert_text(TEXT_NAME);
    let mut txn = doc.transact_mut();
    if !text.is_empty() {
        content.insert(&mut txn, 0, text);
    }
    txn.encode_state_as_update_v1(&StateVector::default())
}

/// Applies `updates` in order to the document encoded in `state` and
/// returns the merged document, encoded again (compacted: one state, with
/// deleted text garbage-collected).
pub fn apply_updates(state: &[u8], updates: &[&[u8]]) -> Result<Applied, YdocError> {
    let doc = load(state)?;
    for update in updates {
        integrate(&doc, update)?;
    }
    let content = doc.get_or_insert_text(TEXT_NAME);
    let txn = doc.transact();
    Ok(Applied {
        text_bytes: content.get_string(&txn).len(),
        state: txn.encode_state_as_update_v1(&StateVector::default()),
    })
}

/// The text of the document encoded in `state`.
pub fn text(state: &[u8]) -> Result<String, YdocError> {
    let doc = load(state)?;
    let content = doc.get_or_insert_text(TEXT_NAME);
    let txn = doc.transact();
    Ok(content.get_string(&txn))
}

/// An update that turns the text of the document encoded in `state` into
/// `new_text`, as one minimal replacement (common prefix and suffix kept).
/// Made with a random client id; empty changes give an empty update.
pub fn diff_update(state: &[u8], new_text: &str) -> Result<Vec<u8>, YdocError> {
    let doc = load(state)?;
    let content = doc.get_or_insert_text(TEXT_NAME);
    let mut txn = doc.transact_mut();
    let old_text = content.get_string(&txn);
    let change = utf16_diff(&old_text, new_text);
    if change.delete > 0 {
        content.remove_range(&mut txn, change.start, change.delete);
    }
    if !change.insert.is_empty() {
        content.insert(&mut txn, change.start, &change.insert);
    }
    Ok(txn.encode_update_v1())
}

/// One replacement in UTF-16 code units: delete `delete` units at `start`,
/// then insert `insert` there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChange {
    pub start: u32,
    pub delete: u32,
    pub insert: String,
}

/// The smallest single replacement that turns `old` into `new`: everything
/// between their common prefix and common suffix (spec "Live co-editing"
/// point 7: a minimal character diff in UTF-16 offsets).
///
/// It works on whole units, never splitting one: a character (so never the
/// two halves of a surrogate pair) or a `\r\n` line ending, which counts as
/// one unit so a change of line ending style replaces the whole ending.
/// Combining marks are characters of their own: the text is exact either
/// way. Positions are in UTF-16 units.
pub fn utf16_diff(old: &str, new: &str) -> TextChange {
    let old_units = units(old);
    let new_units = units(new);
    let prefix = old_units
        .iter()
        .zip(&new_units)
        .take_while(|(a, b)| a == b)
        .count();
    let max_suffix = old_units.len().min(new_units.len()) - prefix;
    let suffix = old_units
        .iter()
        .rev()
        .zip(new_units.iter().rev())
        .take(max_suffix)
        .take_while(|(a, b)| a == b)
        .count();
    TextChange {
        start: utf16_len(&old_units[..prefix]),
        delete: utf16_len(&old_units[prefix..old_units.len() - suffix]),
        insert: new_units[prefix..new_units.len() - suffix].concat(),
    }
}

/// The units a diff never splits: characters, with `\r\n` as one unit.
fn units(text: &str) -> Vec<&str> {
    let mut units = Vec::new();
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let length = if rest.starts_with("\r\n") {
            2
        } else {
            first.len_utf8()
        };
        let (unit, tail) = rest.split_at(length);
        units.push(unit);
        rest = tail;
    }
    units
}

fn utf16_len(units: &[&str]) -> u32 {
    // Files are capped at 4 MiB, far below u32::MAX code units.
    let count: usize = units.iter().map(|unit| unit.encode_utf16().count()).sum();
    u32::try_from(count).unwrap_or(u32::MAX)
}

/// Splits `framed` (each update preceded by its length as a little-endian
/// u32) into its updates. How the writer passes several updates at once.
pub fn split_framed(framed: &[u8]) -> Result<Vec<&[u8]>, YdocError> {
    let mut updates = Vec::new();
    let mut rest = framed;
    while !rest.is_empty() {
        let (length, tail) = rest
            .split_first_chunk::<4>()
            .ok_or_else(|| YdocError::Malformed("truncated length prefix".to_string()))?;
        let length = u32::from_le_bytes(*length) as usize;
        if tail.len() < length {
            return Err(YdocError::Malformed("truncated update".to_string()));
        }
        let (update, tail) = tail.split_at(length);
        updates.push(update);
        rest = tail;
    }
    Ok(updates)
}

fn new_doc(options: Options) -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..options
    })
}

/// A document holding `state`. Its own client id is random and never used
/// to write by the callers that only read or merge.
fn load(state: &[u8]) -> Result<Doc, YdocError> {
    let doc = new_doc(Options::default());
    // Declare the text type before integrating, so it is known as a text.
    doc.get_or_insert_text(TEXT_NAME);
    integrate(&doc, state)?;
    Ok(doc)
}

fn integrate(doc: &Doc, update: &[u8]) -> Result<(), YdocError> {
    let decoded =
        Update::decode_v1(update).map_err(|error| YdocError::Malformed(error.to_string()))?;
    doc.transact_mut()
        .apply_update(decoded)
        .map_err(|error| YdocError::Rejected(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An update made by another peer: load `state`, replace, encode the change.
    fn peer_edit(state: &[u8], client_id: u64, start: u32, delete: u32, insert: &str) -> Vec<u8> {
        let doc = new_doc(Options::with_client_id(ClientID::new(client_id)));
        let content = doc.get_or_insert_text(TEXT_NAME);
        integrate(&doc, state).unwrap();
        let mut txn = doc.transact_mut();
        if delete > 0 {
            content.remove_range(&mut txn, start, delete);
        }
        if !insert.is_empty() {
            content.insert(&mut txn, start, insert);
        }
        txn.encode_update_v1()
    }

    #[test]
    fn seed_round_trips_the_text() {
        for text in ["", "hello", "Caffè ☕ e 🎻 La Follia\n", "a\r\nb\n"] {
            assert_eq!(super::text(&seed(text)).unwrap(), text);
        }
    }

    #[test]
    fn seeding_with_a_fixed_client_id_is_deterministic() {
        assert_eq!(seed_with_client_id("v7", 7), seed_with_client_id("v7", 7));
    }

    #[test]
    fn concurrent_peer_updates_merge() {
        let state = seed("La Follia\n");
        // Two peers edit the same seed without seeing each other.
        let first = peer_edit(&state, 11, 0, 0, "Corelli: ");
        let second = peer_edit(&state, 12, 10, 0, "variazioni\n");
        let merged = apply_updates(&state, &[&first, &second]).unwrap();
        let expected = "Corelli: La Follia\nvariazioni\n";
        assert_eq!(super::text(&merged.state).unwrap(), expected);
        assert_eq!(merged.text_bytes, expected.len());
        // Order and duplicates do not matter.
        let other_order = apply_updates(&state, &[&second, &first, &second]).unwrap();
        assert_eq!(super::text(&other_order.state).unwrap(), expected);
    }

    #[test]
    fn offsets_are_utf16_units() {
        // "🎻" is 2 UTF-16 units (4 UTF-8 bytes), "è" is 1 unit (2 bytes).
        let state = seed("è🎻x");
        let update = peer_edit(&state, 21, 3, 0, "!");
        let merged = apply_updates(&state, &[&update]).unwrap();
        assert_eq!(super::text(&merged.state).unwrap(), "è🎻!x");
        assert_eq!(merged.text_bytes, "è🎻!x".len());

        let removal = peer_edit(&merged.state, 22, 1, 2, "");
        let after = apply_updates(&merged.state, &[&removal]).unwrap();
        assert_eq!(super::text(&after.state).unwrap(), "è!x");
    }

    #[test]
    fn utf16_diff_finds_one_minimal_replacement() {
        assert_eq!(
            utf16_diff("abc", "abc"),
            TextChange {
                start: 3,
                delete: 0,
                insert: String::new()
            }
        );
        assert_eq!(
            utf16_diff("hello world", "hello brave world"),
            TextChange {
                start: 6,
                delete: 0,
                insert: "brave ".to_string()
            }
        );
        assert_eq!(
            utf16_diff("caffè latte", "caffè"),
            TextChange {
                start: 5,
                delete: 6,
                insert: String::new()
            }
        );
        // After an emoji, positions count 2 units for it.
        assert_eq!(
            utf16_diff("🎻a", "🎻b"),
            TextChange {
                start: 2,
                delete: 1,
                insert: "b".to_string()
            }
        );
        // Two emoji sharing their high surrogate are still whole characters.
        assert_eq!(
            utf16_diff("😀", "😁"),
            TextChange {
                start: 0,
                delete: 2,
                insert: "😁".to_string()
            }
        );
        // A repeated run: the suffix does not overlap the prefix.
        assert_eq!(
            utf16_diff("aaa", "aa"),
            TextChange {
                start: 2,
                delete: 1,
                insert: String::new()
            }
        );
    }

    #[test]
    fn utf16_diff_keeps_crlf_line_endings_whole() {
        assert_eq!(
            utf16_diff("a\r\nb", "a\nb"),
            TextChange {
                start: 1,
                delete: 2,
                insert: "\n".to_string()
            }
        );
        assert_eq!(
            utf16_diff("a\r\n", "a\r\nb\r\n"),
            TextChange {
                start: 3,
                delete: 0,
                insert: "b\r\n".to_string()
            }
        );
        // A lone "\r" becoming "\r\n" is one ending replaced by another.
        assert_eq!(
            utf16_diff("a\rb", "a\r\nb"),
            TextChange {
                start: 1,
                delete: 1,
                insert: "\r\n".to_string()
            }
        );
    }

    /// Applies the server's diff update for `target` to `state` and checks the text.
    fn assert_diff_reaches(state: &[u8], target: &str) {
        let update = diff_update(state, target).unwrap();
        let merged = apply_updates(state, &[&update]).unwrap();
        assert_eq!(
            super::text(&merged.state).unwrap(),
            target,
            "target {target:?}"
        );
        assert_eq!(merged.text_bytes, target.len());
    }

    #[test]
    fn diff_update_handles_emoji_and_surrogate_pairs() {
        let state = seed("a😀b 👩‍👩‍👧 c");
        for target in ["a😁b 👩‍👩‍👧 c", "a😀😀b 👩‍👩‍👧 c", "ab 👩‍👩‍👧 c", "a😀b 👩‍👩‍👦 c", "😀", ""]
        {
            assert_diff_reaches(&state, target);
        }
        // Emoji sharing their high surrogate: the diff replaces whole characters.
        assert_eq!(utf16_diff("x😀", "x😁").start, 1);
        assert_eq!(utf16_diff("x😀", "x😁").delete, 2);
    }

    #[test]
    fn diff_update_handles_combining_characters() {
        // "e" + COMBINING ACUTE ACCENT, versus the precomposed "é".
        let decomposed = "cafe\u{301} ok";
        let state = seed(decomposed);
        for target in [
            "café ok",
            "cafe\u{301}\u{302} ok",
            "cafe ok",
            "caf\u{301} ok",
            "cafe\u{301}\u{301} ok",
        ] {
            assert_diff_reaches(&state, target);
        }
    }

    #[test]
    fn diff_update_handles_line_endings() {
        let state = seed("one\r\ntwo\r\n");
        for target in [
            "one\ntwo\n",
            "one\r\ntwo\r\nthree\r\n",
            "one\r\n\r\ntwo\r\n",
            "one\rtwo",
        ] {
            assert_diff_reaches(&state, target);
        }
    }

    #[test]
    fn an_outside_write_keeps_a_concurrent_insert_at_the_cursor() {
        // An editor types at its cursor (offset 6) while the server turns the
        // same version into an agent's text: both survive, the typing where it was.
        let state = seed("Hello world\n");
        let typing = peer_edit(&state, 51, 6, 0, "brave ");
        let agent = diff_update(&state, "Hello world!\nBy the agent 🎻\n").unwrap();
        let expected = "Hello brave world!\nBy the agent 🎻\n";
        for order in [[&typing, &agent], [&agent, &typing]] {
            let merged = apply_updates(&state, &[order[0], order[1]]).unwrap();
            assert_eq!(super::text(&merged.state).unwrap(), expected);
        }
        // The editor, having typed, receives the server's update afterwards.
        let editor = apply_updates(&state, &[&typing]).unwrap();
        let received = apply_updates(&editor.state, &[&agent]).unwrap();
        assert_eq!(super::text(&received.state).unwrap(), expected);
    }

    #[test]
    fn an_outside_write_at_the_same_place_as_typing_keeps_both() {
        let state = seed("ab");
        let typing = peer_edit(&state, 61, 1, 0, "X");
        let agent = diff_update(&state, "aYb").unwrap();
        let merged = apply_updates(&state, &[&typing, &agent]).unwrap();
        let text = super::text(&merged.state).unwrap();
        assert!(text == "aXYb" || text == "aYXb", "{text}");
        // Every peer converges on the same text, whatever the order.
        let other = apply_updates(&state, &[&agent, &typing]).unwrap();
        assert_eq!(super::text(&other.state).unwrap(), text);
    }

    #[test]
    fn diff_updates_reach_every_target_in_a_sweep() {
        let texts = [
            "",
            "a",
            "abc",
            "a\r\nb",
            "😀",
            "😀😁",
            "e\u{301}",
            "é",
            "La Follia\nCorelli 🎻\n",
            "La Follia\r\nVivaldi\r\n",
        ];
        for from in texts {
            let state = seed(from);
            for to in texts {
                assert_diff_reaches(&state, to);
            }
        }
    }

    #[test]
    fn diff_update_turns_the_text_into_the_new_text() {
        let state = seed("Caffè ☕ e 🎻\nriga due\n");
        for target in [
            "Caffè ☕ e 🎻🎻\nriga due\n",
            "",
            "nuovo testo é",
            "Caffè\nriga due\n",
        ] {
            let update = diff_update(&state, target).unwrap();
            let merged = apply_updates(&state, &[&update]).unwrap();
            assert_eq!(super::text(&merged.state).unwrap(), target);
        }
    }

    #[test]
    fn diff_updates_merge_with_concurrent_edits() {
        let state = seed("one\ntwo\nthree\n");
        let ours = diff_update(&state, "one\n2\nthree\n").unwrap();
        let theirs = peer_edit(&state, 31, 14, 0, "four\n");
        let merged = apply_updates(&state, &[&theirs, &ours]).unwrap();
        assert_eq!(super::text(&merged.state).unwrap(), "one\n2\nthree\nfour\n");
    }

    #[test]
    fn deleted_text_is_compacted() {
        let big = "x".repeat(10_000);
        let state = seed(&big);
        let clear = peer_edit(&state, 41, 0, 10_000, "");
        let merged = apply_updates(&state, &[&clear]).unwrap();
        assert_eq!(merged.text_bytes, 0);
        assert!(
            merged.state.len() < 100,
            "state is {} bytes",
            merged.state.len()
        );
    }

    #[test]
    fn garbage_is_an_error_not_a_panic() {
        let state = seed("x");
        for garbage in [
            &b"\xff\xff\xff\xff\xff"[..],
            &b"\x01"[..],
            &b"not an update at all"[..],
        ] {
            assert!(apply_updates(&state, &[garbage]).is_err());
        }
        assert!(super::text(b"\x05").is_err());
    }

    #[test]
    fn framing_splits_and_rejects_truncation() {
        let framed = [
            &2u32.to_le_bytes()[..],
            b"ab",
            &0u32.to_le_bytes()[..],
            &1u32.to_le_bytes()[..],
            b"c",
        ]
        .concat();
        assert_eq!(
            split_framed(&framed).unwrap(),
            vec![&b"ab"[..], &b""[..], &b"c"[..]]
        );
        assert!(split_framed(&[1, 0]).is_err());
        assert!(split_framed(&[3, 0, 0, 0, b'a']).is_err());
        assert!(split_framed(&[]).unwrap().is_empty());
    }
}

/// Updates made by the `yjs` npm package (13.6.33, the editor's version) on
/// a document seeded here, so both implementations are checked against each
/// other: generated by loading `seed_with_client_id(SEED_TEXT, 1)` into a
/// `Y.Doc`, editing it, and encoding each change with
/// `Y.encodeStateAsUpdate(doc, stateVectorBefore)`.
#[cfg(test)]
mod yjs_vectors {
    use super::*;

    const SEED_TEXT: &str = "Caffè ☕ e 🎻\nLa Follia\n";
    const SEED_HEX: &str =
        "01010100040107636f6e74656e741c43616666c3a820e29895206520f09f8ebb0a4c6120466f6c6c69610a00";
    /// Peer 101: inserts "🎻" right after the emoji (UTF-16 index 12).
    const A1_HEX: &str = "01016500c4010b010c04f09f8ebb00";
    /// Peer 101 again: replaces "è" with "é".
    const A2_HEX: &str = "01016502c40104010502c3a90101010401";
    /// Peer 202, concurrently on the seed: appends "Corelli\n".
    const B1_HEX: &str = "0101ca010084011608436f72656c6c690a00";

    fn bytes(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn the_seed_is_what_yjs_loaded() {
        assert_eq!(seed_with_client_id(SEED_TEXT, 1), bytes(SEED_HEX));
    }

    #[test]
    fn seed_plus_browser_updates_give_the_browser_text() {
        let (a1, a2, b1) = (bytes(A1_HEX), bytes(A2_HEX), bytes(B1_HEX));
        let expected = "Caffé ☕ e 🎻🎻\nLa Follia\nCorelli\n";
        let merged = apply_updates(&bytes(SEED_HEX), &[&a1, &a2, &b1]).unwrap();
        assert_eq!(text(&merged.state).unwrap(), expected);
        assert_eq!(merged.text_bytes, expected.len());
        // Arrival order does not matter, even a later update before an earlier one.
        let reordered = apply_updates(&bytes(SEED_HEX), &[&b1, &a2, &a1]).unwrap();
        assert_eq!(text(&reordered.state).unwrap(), expected);
    }
}
