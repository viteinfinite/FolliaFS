//! `follia blame PATH [--at-seq N] [--text]`.
//!
//! Blame shows who wrote each line; it is not a read to base a write on,
//! so nothing is recorded in the session.

use follia_client::{BlameRequest, BlameResult};

use super::{connect, print_json};
use crate::cli::BlameArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(config: &Config, session: &mut Session, args: BlameArgs) -> Result<(), CliError> {
    let request = BlameRequest {
        path: args.path,
        at_seq: args.at_seq,
    };
    let client = connect(config, session).await?;
    let result = client.blame(&request).await;
    client.close().await;
    let result = result?;

    if args.text {
        print!("{}", as_text(&result));
        Ok(())
    } else {
        print_json(&result)
    }
}

/// One `seq author | line` row per line, with the columns aligned.
pub(crate) fn as_text(result: &BlameResult) -> String {
    let seq_width = result
        .lines
        .iter()
        .map(|line| line.seq.to_string().len())
        .max()
        .unwrap_or(1);
    let author_width = result
        .lines
        .iter()
        .map(|line| author_of(line.author.as_deref()).len())
        .max()
        .unwrap_or(1);
    let mut text = String::new();
    for line in &result.lines {
        let author = author_of(line.author.as_deref());
        text.push_str(&format!(
            "{:>seq_width$} {author:<author_width$} | {}\n",
            line.seq, line.line
        ));
    }
    text
}

/// The author of a commit whose row is no longer kept is unknown.
fn author_of(author: Option<&str>) -> &str {
    author.unwrap_or("?")
}

#[cfg(test)]
mod tests {
    use super::*;
    use follia_client::BlamedLine;

    fn line(seq: u64, author: Option<&str>, text: &str) -> BlamedLine {
        BlamedLine {
            seq,
            author: author.map(String::from),
            created_at: None,
            line: text.to_string(),
        }
    }

    #[test]
    fn text_output_aligns_columns() {
        let result = BlameResult {
            path: "a.md".into(),
            version: 3,
            at_seq: 12,
            lines: vec![
                line(3, Some("alice"), "title"),
                line(12, Some("bot"), "body"),
                line(7, None, ""),
            ],
            truncated: false,
            history_floor_seq: 0,
            epoch: 1,
        };
        assert_eq!(
            as_text(&result),
            " 3 alice | title\n12 bot   | body\n 7 ?     | \n"
        );
    }
}
