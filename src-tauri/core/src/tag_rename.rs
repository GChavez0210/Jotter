//! Renames or merges a tag across the vault: YAML frontmatter lists and inline `#tags`.
//!
//! The plan reuses the link-update machinery: per-note text edits with the note's text as it
//! was read, offsets counted in editor units (UTF-16, one unit per line break), applied through
//! the same revision-checked path. Renaming `a` also renames its nested children, so `a/b`
//! becomes `new/b`. Matching is case-insensitive; each tag keeps the rest of its path as
//! written. The destination may already exist, which is what a merge is.
//!
//! The inline scan keeps the boundaries the tag extractor uses, and adds what a rewriter must
//! not touch: headings, wikilink and URL anchors, escaped `#`, HTML comments, inline code, and
//! fenced or indented code are never edited. Frontmatter tags are found with the same parse the
//! extractor runs, so a tag the index counts is a tag the planner rewrites.

use crate::index::scan_dir_files_from_disk;
use crate::link_update::{units_at, LinkUpdatePlan, NoteEdits, TextEdit};
use crate::links::split_yaml_frontmatter;
use crate::md_scan::{in_spans, inline_code_spans, prose_lines};
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// True when the string can be a tag: letters, numbers, `_`, `-`, `/`, and a non-digit.
pub fn is_tag(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-' || c == '/')
        && value.chars().any(|c| !c.is_numeric())
}

/// What `token` becomes when the tag `from` is renamed to `to`: `to` for the tag itself, and
/// `to` plus the rest of the path for a nested tag. `None` leaves the token alone.
fn rename_for(token: &str, from_lower: &str, to: &str) -> Option<String> {
    if token.to_lowercase() == from_lower {
        return Some(to.to_string());
    }
    for (slash, _) in token.match_indices('/') {
        if token[..slash].to_lowercase() == from_lower {
            return Some(format!("{}/{}", to, &token[slash + 1..]));
        }
    }
    None
}

struct ByteEdit {
    from: usize,
    to: usize,
    expected: String,
    insert: String,
}

/// Plans the rewrites of `from` (and its nested children) to `to` across the vault. An equal
/// destination plans nothing.
pub fn plan_tag_renames(vault_root: &Path, from: &str, to: &str) -> Result<LinkUpdatePlan, String> {
    let from = from.trim().trim_start_matches('#');
    let to = to.trim().trim_start_matches('#');
    if !is_tag(from) {
        return Err(format!("Not a tag: '{from}'"));
    }
    if !is_tag(to) {
        return Err(format!("Not a tag: '{to}'"));
    }
    if from == to {
        return Ok(LinkUpdatePlan::default());
    }
    let from_lower = from.to_lowercase();

    let mut plan = LinkUpdatePlan::default();
    for note in scan_dir_files_from_disk(vault_root, vault_root)? {
        let edits = tag_edits(&note.content, &from_lower, to);
        if !edits.is_empty() {
            plan.link_count += edits.len();
            plan.notes.push(NoteEdits {
                path: note.path,
                content: note.content,
                edits,
            });
        }
    }
    plan.notes.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(plan)
}

fn tag_edits(content: &str, from_lower: &str, to: &str) -> Vec<TextEdit> {
    let (body, fm) = split_yaml_frontmatter(content);
    let body_start = content.len() - body.len();
    let mut byte_edits: Vec<ByteEdit> = Vec::new();
    if let Some(fm) = fm {
        frontmatter_edits(fm, frontmatter_start(content, body_start, fm.len()), from_lower, to, &mut byte_edits);
    }
    body_edits(body, body_start, from_lower, to, &mut byte_edits);

    // Byte offsets become editor units, which is how the editor and the applier count.
    let mut offsets: Vec<usize> = byte_edits.iter().flat_map(|e| [e.from, e.to]).collect();
    offsets.sort_unstable();
    offsets.dedup();
    let units = units_at(content, &offsets);
    let resolved: HashMap<usize, usize> = offsets.into_iter().zip(units).collect();
    byte_edits.sort_by_key(|e| e.from);
    byte_edits
        .into_iter()
        .map(|e| TextEdit {
            from: resolved[&e.from],
            to: resolved[&e.to],
            expected: e.expected,
            insert: e.insert,
        })
        .collect()
}

/// The byte offset of the frontmatter's inner text: the head without its closing `---` line
/// and the opening one.
fn frontmatter_start(content: &str, body_start: usize, fm_len: usize) -> usize {
    let head = &content.as_bytes()[..body_start];
    let tail = if head.ends_with(b"\n---\r\n") {
        6
    } else if head.ends_with(b"\n---\n") {
        5
    } else {
        4
    };
    body_start - tail - fm_len
}

/// The inner frontmatter's tag tokens, as the extractor reads them: a bracket or comma list on
/// the `tags:` line, or the lines below it. A quoted or `#`-prefixed token keeps its
/// punctuation when it is rewritten.
fn frontmatter_edits(
    fm: &str,
    fm_start: usize,
    from_lower: &str,
    to: &str,
    out: &mut Vec<ByteEdit>,
) {
    let mut in_tags_list = false;
    let mut offset = fm_start;
    for raw_line in fm.split_inclusive('\n') {
        let line = raw_line.strip_suffix('\n').unwrap_or(raw_line);
        let line_start = offset;
        offset += raw_line.len();
        // The parse runs on the line without its `\r`; offsets stay absolute.
        let content_line = line.strip_suffix('\r').unwrap_or(line);
        let trimmed_start = line_start + (content_line.len() - content_line.trim_start().len());
        let trimmed = content_line.trim_start().trim_end();

        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        if in_tags_list {
            if let Some(item) = trimmed.strip_prefix('-') {
                let item_start = trimmed_start + (trimmed.len() - item.len());
                token_edit(item, item_start, from_lower, to, out);
                continue;
            } else if line.starts_with(' ') || line.starts_with('\t') {
                split_tokens(trimmed, trimmed_start, from_lower, to, out);
                continue;
            }
            in_tags_list = false;
        }

        if let Some((key, val)) = trimmed.split_once(':') {
            let key_norm = key.trim().to_ascii_lowercase();
            if key_norm != "tags" && key_norm != "tag" {
                continue;
            }
            // `val` is the rest of the trimmed line after the key's colon.
            let val_start = trimmed_start + (trimmed.len() - val.len());
            let val_trimmed_start = val_start + (val.len() - val.trim_start().len());
            let val_trimmed = val.trim();
            if val_trimmed.is_empty() {
                in_tags_list = true;
            } else if let Some(inner) = val_trimmed
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
            {
                // Tokens sit between the brackets, split on commas.
                let mut base = val_trimmed_start + 1;
                for part in inner.split(',') {
                    token_edit(part, base, from_lower, to, out);
                    base += part.len() + 1;
                }
            } else {
                split_tokens(val_trimmed, val_trimmed_start, from_lower, to, out);
            }
        }
    }
}

/// Splits a value region on commas and spaces, the way the extractor reads an inline list.
fn split_tokens(region: &str, region_start: usize, from_lower: &str, to: &str, out: &mut Vec<ByteEdit>) {
    let mut base = region_start;
    for part in region.split([',', ' ']) {
        token_edit(part, base, from_lower, to, out);
        base += part.len() + 1;
    }
}

/// Plans the edit for one frontmatter token region, when its cleaned text is the renamed tag.
fn token_edit(region: &str, region_start: usize, from_lower: &str, to: &str, out: &mut Vec<ByteEdit>) {
    let Some((core_start, cleaned)) = cleaned_token(region) else {
        return;
    };
    let Some(replacement) = rename_for(cleaned, from_lower, to) else {
        return;
    };
    // The span covers only the tag text; the quotes or `#` a token may have stay as they are.
    let abs = region_start + core_start;
    out.push(ByteEdit {
        from: abs,
        to: abs + cleaned.len(),
        expected: cleaned.to_string(),
        insert: replacement,
    });
}

/// The byte offset of a token's tag text inside its region, and that text, following the same
/// cleaning the extractor applies to every frontmatter token.
fn cleaned_token(region: &str) -> Option<(usize, &str)> {
    let punct = |c: char| c == '"' || c == '\'' || c == '[' || c == ']';
    // The extractor strips punctuation from both ends, then spacing, then leading `#`s; the
    // cleaned text is a prefix of what those steps leave at the front.
    let lead = region.len() - region.trim_start().len();
    let trimmed = &region[lead..];
    let leading_punct = trimmed.len() - trimmed.trim_start_matches(punct).len();
    let after_punct = &trimmed[leading_punct..];
    let leading_space = after_punct.len() - after_punct.trim_start().len();
    let after_space = &after_punct[leading_space..];
    let leading_hash = after_space.len() - after_space.trim_start_matches('#').len();
    let core = after_space[leading_hash..]
        .trim_end_matches(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '[' || c == ']');
    if core.is_empty() || !is_tag(core) {
        return None;
    }
    Some((lead + leading_punct + leading_space + leading_hash, core))
}

/// Inline `#tags` in the body, outside code, comments, and frontmatter.
fn body_edits(body: &str, body_start: usize, from_lower: &str, to: &str, out: &mut Vec<ByteEdit>) {
    // Parser ranges also cover setext headings and headings nested inside quotes or lists.
    let arena = comrak::Arena::new();
    let document = comrak::parse_document(&arena, body, &comrak::Options::default());
    let heading_lines: HashSet<_> = document.descendants().filter_map(|node| {
        let data = node.data.borrow();
        matches!(data.value, comrak::nodes::NodeValue::Heading(_))
            .then_some((data.sourcepos.start.line, data.sourcepos.end.line))
    }).flat_map(|(start, end)| start..=end).collect();
    let mut in_comment = false;
    for line in prose_lines(body) {
        let in_heading = heading_lines.contains(&(line.index + 1));
        let code = inline_code_spans(line.text);
        let chars: Vec<char> = line.text.chars().collect();
        let byte_at: Vec<usize> = line.text.char_indices().map(|(b, _)| b).collect();
        let mut i = 0;
        // A comment from a previous line keeps the line out until it closes.
        if in_comment {
            match line.text.find("-->") {
                Some(rel) => {
                    in_comment = false;
                    i = char_index_at(line.text, rel + 3);
                }
                None => continue,
            }
        }
        while i < chars.len() {
            if in_spans(&code, byte_at[i]) {
                i += 1;
                continue;
            }
            if chars[i] == '<' && line.text[byte_at[i]..].starts_with("<!--") {
                in_comment = true;
                match line.text[byte_at[i] + 4..].find("-->") {
                    Some(rel) => {
                        in_comment = false;
                        i = char_index_at(line.text, byte_at[i] + 4 + rel + 3);
                    }
                    None => break,
                }
                continue;
            }
            if chars[i] == '#' && !in_heading {
                let prev_ok = i == 0 || chars[i - 1].is_whitespace();
                if prev_ok && i + 1 < chars.len() && is_tag_char(chars[i + 1]) {
                    let mut j = i + 1;
                    while j < chars.len() && is_tag_char(chars[j]) {
                        j += 1;
                    }
                    let token: String = chars[i + 1..j].iter().collect();
                    if let Some(replacement) = rename_for(&token, from_lower, to) {
                        let start = body_start + line.offset + byte_at[i];
                        let end = body_start
                            + line.offset
                            + byte_at.get(j).copied().unwrap_or(line.text.len());
                        out.push(ByteEdit {
                            from: start,
                            to: end,
                            expected: chars[i..j].iter().collect(),
                            insert: format!("#{replacement}"),
                        });
                    }
                    i = j;
                    continue;
                }
            }
            i += 1;
        }
    }
}

fn char_index_at(text: &str, byte: usize) -> usize {
    text.char_indices().position(|(b, _)| b >= byte).unwrap_or(text.chars().count())
}

fn is_tag_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-' || c == '/'
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Applies the plan's edits to the original text and returns the result.
    fn apply(note: &str, from: &str, to: &str) -> String {
        let edits = tag_edits(note, &from.to_lowercase(), to);
        let (out, result) = crate::link_update::apply_edits_to_string(note, &edits);
        assert_eq!(result.skipped, 0, "every planned edit must still find its text");
        out
    }

    #[test]
    fn renames_frontmatter_inline_and_block_lists() {
        assert_eq!(
            apply("---\ntags: [a, b, \"c a\"]\n---\nbody", "a", "x"),
            "---\ntags: [x, b, \"c a\"]\n---\nbody"
        );
        assert_eq!(
            apply("---\ntags:\n  - a\n  - b\n---\nbody", "a", "x"),
            "---\ntags:\n  - x\n  - b\n---\nbody"
        );
        assert_eq!(
            apply("---\nTags: a, b\n---\nbody", "a", "x"),
            "---\nTags: x, b\n---\nbody"
        );
    }

    #[test]
    fn keeps_quoting_and_hash_prefixes_of_frontmatter_tokens() {
        assert_eq!(
            apply("---\ntags: [\"old\", 'two']\n---\nbody", "old", "new"),
            "---\ntags: [\"new\", 'two']\n---\nbody"
        );
        assert_eq!(apply("---\ntags: [#a]\n---\nbody", "a", "x"), "---\ntags: [#x]\n---\nbody");
    }

    #[test]
    fn renames_inline_tags_in_the_body() {
        assert_eq!(
            apply("a #old and #old/nested here", "old", "new"),
            "a #new and #new/nested here"
        );
    }

    #[test]
    fn matching_is_case_insensitive_and_keeps_the_rest_of_the_path() {
        assert_eq!(apply("#Old #OLD", "old", "new"), "#new #new");
        assert_eq!(apply("#old/Mixed", "OLD", "x"), "#x/Mixed");
    }

    #[test]
    fn nested_parent_renames_keep_deeper_children_and_unicode_suffixes() {
        assert_eq!(apply("#a/b #A/B/深い #a/bc #a/b/c/d", "a/b", "x"),
            "#x #x/深い #a/bc #x/c/d");
        assert_eq!(apply("#İ/b/child", "İ/b", "x"), "#x/child");
    }

    #[test]
    fn heading_tags_are_protected_in_atx_setext_and_nested_headings() {
        let note = "# Heading #old\n\nTitle #old\n---\n\n> ## Quote #old\n\n#old\n";
        assert_eq!(apply(note, "old", "new"),
            "# Heading #old\n\nTitle #old\n---\n\n> ## Quote #old\n\n#new\n");
    }

    #[test]
    fn never_touches_code_comments_headings_or_anchors() {
        let note = "# Heading\n\n#old\n\n<!-- #old -->\n\n```\n#old\n```\n\n`#old`\n\n[link](http://x#old)\n\n[[Note#old]]\n\n\\#old\n";
        assert_eq!(
            apply(note, "old", "new"),
            "# Heading\n\n#new\n\n<!-- #old -->\n\n```\n#old\n```\n\n`#old`\n\n[link](http://x#old)\n\n[[Note#old]]\n\n\\#old\n"
        );
    }

    #[test]
    fn a_case_only_rename_rewrites_the_spelling() {
        assert_eq!(apply("a #Web and #web", "web", "Web"), "a #Web and #Web");
    }

    #[test]
    fn an_equal_destination_plans_nothing() {
        let plan = plan_tag_renames(Path::new("/nowhere"), "same", "same").unwrap();
        assert!(plan.notes.is_empty());
    }

    #[test]
    fn an_invalid_destination_is_refused() {
        assert!(plan_tag_renames(Path::new("/nowhere"), "a", "").is_err());
        assert!(plan_tag_renames(Path::new("/nowhere"), "a", "2024").is_err());
        assert!(plan_tag_renames(Path::new("/nowhere"), "a", "a b").is_err());
    }

    #[test]
    fn offsets_survive_crlf_notes() {
        let note = "first\r\n#old\r\n";
        assert_eq!(apply(note, "old", "new"), "first\r\n#new\r\n");
    }

    #[test]
    fn plans_rewrites_across_a_vault() {
        let vault = tempfile::tempdir().unwrap();
        std::fs::write(vault.path().join("A.md"), "#old here\n").unwrap();
        std::fs::write(vault.path().join("B.md"), "---\ntags: [old/sub]\n---\nbody\n").unwrap();
        std::fs::write(vault.path().join("C.md"), "#other\n").unwrap();
        let plan = plan_tag_renames(vault.path(), "old", "new").unwrap();
        assert_eq!(plan.link_count, 2);
        assert_eq!(plan.notes.len(), 2);
        assert_eq!(plan.notes[0].path, "A.md");
        let (out, _) = crate::link_update::apply_edits_to_string("#old here\n", &plan.notes[0].edits);
        assert_eq!(out, "#new here\n");
        let (out, _) = crate::link_update::apply_edits_to_string(
            &plan.notes[1].content,
            &plan.notes[1].edits,
        );
        assert_eq!(out, "---\ntags: [new/sub]\n---\nbody\n");
    }
}
