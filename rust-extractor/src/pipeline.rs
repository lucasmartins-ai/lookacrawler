use std::collections::HashMap;

use dom_query::{Document, Matcher, NodeId, NodeRef};
use url::Url;

use crate::markdown::{render_markdown, MarkdownOptions};
use crate::readability::extract_article;
use crate::{ExtractError, ExtractOptions};

const MIN_USEFUL_MARKDOWN_CHARS: usize = 200;

const TAGS_TO_REMOVE: &[&str] = &[
    "script", "style", "svg", "iframe", "noscript", "nav", "footer", "form", "template",
];

pub fn process_html_to_markdown(
    raw_html: &str,
    options: &ExtractOptions,
) -> Result<String, ExtractError> {
    let document_uri = Url::parse(&options.url)
        .map_err(|e| ExtractError::DelegateToTs(format!("invalid url: {}", e)))?;

    // Pre-validate CSS selector if provided so invalid/exotic selectors delegate cleanly to TS
    let compiled_selector = match options.css_selector.as_deref().map(str::trim) {
        Some(sel) if !sel.is_empty() => match Matcher::new(sel) {
            Ok(m) => Some(m),
            Err(e) => {
                return Err(ExtractError::DelegateToTs(format!(
                    "unsupported selector: {:?}",
                    e
                )))
            }
        },
        _ => None,
    };

    let (markdown, pruned_any) = render_pass(
        raw_html,
        &document_uri,
        compiled_selector.as_ref(),
        options,
        true,
    )?;

    let md_utf16_len = markdown.encode_utf16().count();
    if md_utf16_len >= MIN_USEFUL_MARKDOWN_CHARS || !pruned_any {
        return Ok(markdown);
    }

    let (fallback, _) = render_pass(
        raw_html,
        &document_uri,
        compiled_selector.as_ref(),
        options,
        false,
    )?;

    let fallback_utf16_len = fallback.encode_utf16().count();
    if (md_utf16_len as f64) < (fallback_utf16_len as f64) * 0.25 {
        Ok(fallback)
    } else {
        Ok(markdown)
    }
}

fn render_pass(
    raw_html: &str,
    document_uri: &Url,
    selector: Option<&Matcher>,
    options: &ExtractOptions,
    prune_links: bool,
) -> Result<(String, bool), ExtractError> {
    // HTML5 parse with scripting_enabled = false (dom_query default)
    let doc = Document::from(raw_html);

    // 1. Resolve relative URLs against page URL (not <base>, matching extractor.ts Step 1)
    resolve_relative_urls(&doc, document_uri);

    // 2. Aggressive DOM pruning (token economy)
    prune_unwanted_tags(&doc);

    // 3. Prune high link-density boilerplate
    let pruned_any = if prune_links {
        prune_high_link_density(&doc)
    } else {
        false
    };

    let md_opts = MarkdownOptions {
        link_format: options.link_format,
        image_mode: options.image_mode,
    };

    // 4. Targeted extraction (CSS selector)
    if let Some(matcher) = selector {
        let matched = doc.select_single_matcher(matcher);
        if let Some(target) = matched.nodes().first() {
            let md = render_markdown(&doc, target.id, md_opts);
            return Ok((md, pruned_any));
        }
    }

    // Compute live baseURI after pruning (matches extractor.ts: first surviving base[href] anywhere)
    let base_uri = compute_live_base_uri(&doc, document_uri);

    // 5. Readability & direct Markdown emission (zero HTML re-parse!)
    if let Some((article_doc, article_id)) = extract_article(&doc, document_uri, &base_uri) {
        let md = render_markdown(&article_doc, article_id, md_opts);
        return Ok((md, pruned_any));
    }

    // Fallback to document.body if Readability returned None
    if let Some(body) = doc.body() {
        let md = render_markdown(&doc, body.id, md_opts);
        return Ok((md, pruned_any));
    }

    Ok((String::new(), pruned_any))
}

fn resolve_relative_urls(doc: &Document, base_url: &Url) {
    let mut updates: Vec<(NodeId, &'static str, String)> = Vec::new();
    for node in doc.root().descendants_it() {
        if !node.is_element() {
            continue;
        }
        match node.node_name().as_deref() {
            Some("a") => {
                if let Some(href) = node.attr("href") {
                    let h = href.as_ref();
                    if !h.is_empty()
                        && !h.starts_with('#')
                        && !h.starts_with("mailto:")
                        && !h.starts_with("tel:")
                        && !h.starts_with("javascript:")
                    {
                        if let Ok(resolved) = base_url.join(h) {
                            let s = resolved.as_str();
                            if s != h {
                                updates.push((node.id, "href", s.to_string()));
                            }
                        }
                    }
                }
            }
            Some("img") => {
                if let Some(src) = node.attr("src") {
                    let s = src.as_ref();
                    if !s.is_empty() && !s.starts_with("data:") {
                        if let Ok(resolved) = base_url.join(s) {
                            let resolved_str = resolved.as_str();
                            if resolved_str != s {
                                updates.push((node.id, "src", resolved_str.to_string()));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    for (id, attr, val) in updates {
        doc.tree.get_unchecked(&id).set_attr(attr, &val);
    }
}

fn prune_unwanted_tags(doc: &Document) {
    let mut to_remove: Vec<NodeId> = Vec::new();
    let mut stack: Vec<NodeId> = vec![doc.root().id];
    while let Some(id) = stack.pop() {
        let node = doc.tree.get_unchecked(&id);
        if node.is_element() {
            if let Some(tag) = node.node_name() {
                if TAGS_TO_REMOVE.contains(&tag.as_ref()) {
                    to_remove.push(id);
                    continue; // Skip children of removed subtree
                }
            }
        }
        for child in node.children_it(true) {
            if child.is_element() {
                stack.push(child.id);
            }
        }
    }
    for id in to_remove {
        doc.tree.remove_from_parent(&id);
    }
}

fn compute_live_base_uri(doc: &Document, document_uri: &Url) -> Url {
    for node in doc.root().descendants_it() {
        if node.is_element() && node.node_name().as_deref() == Some("base") {
            if let Some(href) = node.attr("href") {
                if !href.is_empty() {
                    if let Ok(resolved) = document_uri.join(&href) {
                        return resolved;
                    }
                }
                // First base[href] matched; if invalid, JS falls back to documentURI
                return document_uri.clone();
            }
        }
    }
    document_uri.clone()
}

#[derive(Default, Clone, Copy)]
struct LinkDensityStats {
    non_ws_chars: usize,
    link_count: usize,
    link_non_ws_chars: usize,
}

fn count_non_ws_chars(s: &str) -> usize {
    s.chars().filter(|c| !c.is_whitespace()).count()
}

/// O(N) bottom-up stats + pre-order removal matching `pruneHighLinkDensityElements` in extractor.ts.
fn prune_high_link_density(doc: &Document) -> bool {
    let root_id = doc.root().id;

    // Post-order traversal to aggregate stats in O(N)
    let mut order: Vec<(NodeId, bool)> = vec![(root_id, false)];
    let mut post_order: Vec<NodeId> = Vec::with_capacity(256);
    let mut anchor_count = 0usize;
    while let Some((id, visited)) = order.pop() {
        if visited {
            post_order.push(id);
            continue;
        }
        order.push((id, true));
        let node = doc.tree.get_unchecked(&id);
        if node.is_element() && node.node_name().as_deref() == Some("a") {
            anchor_count += 1;
        }
        for child in node.children_it(true) {
            if child.is_element() || child.is_text() {
                order.push((child.id, false));
            }
        }
    }

    // Cannot possibly reach link_count >= 3 if whole document has < 3 anchors
    if anchor_count < 3 {
        return false;
    }

    let mut stats: HashMap<NodeId, LinkDensityStats> = HashMap::with_capacity(post_order.len());

    for id in post_order {
        let node = doc.tree.get_unchecked(&id);
        if node.is_text() {
            let n = count_non_ws_chars(&node.text());
            stats.insert(
                id,
                LinkDensityStats {
                    non_ws_chars: n,
                    link_count: 0,
                    link_non_ws_chars: 0,
                },
            );
            continue;
        }

        let mut acc = LinkDensityStats::default();
        for child in node.children_it(false) {
            if let Some(&st) = stats.get(&child.id) {
                acc.non_ws_chars += st.non_ws_chars;
                acc.link_count += st.link_count;
                acc.link_non_ws_chars += st.link_non_ws_chars;
            }
        }

        if node.is_element() && node.node_name().as_deref() == Some("a") {
            acc.link_count += 1;
            // For <a>, its entire non-ws text contributes to link_non_ws_chars
            acc.link_non_ws_chars = acc.non_ws_chars;
        }

        stats.insert(id, acc);
    }

    // Pre-order removal sweep
    let mut removed_any = false;
    let mut stack: Vec<NodeId> = vec![root_id];
    while let Some(id) = stack.pop() {
        let node = doc.tree.get_unchecked(&id);
        if is_high_link_density_candidate(&node, &stats) {
            node.remove_from_parent();
            removed_any = true;
            continue;
        }
        for child in node.children_it(true) {
            if child.is_element() {
                stack.push(child.id);
            }
        }
    }
    removed_any
}

fn is_high_link_density_candidate(
    node: &NodeRef<'_>,
    stats: &HashMap<NodeId, LinkDensityStats>,
) -> bool {
    if !node.is_element() {
        return false;
    }
    let tag = match node.node_name() {
        Some(t) => t,
        None => return false,
    };
    if !matches!(tag.as_ref(), "div" | "section" | "aside" | "ul" | "ol") {
        return false;
    }
    if let Some(id) = node.id_attr() {
        if id.as_ref() == "content" || id.as_ref() == "main" {
            return false;
        }
    }
    let st = match stats.get(&node.id) {
        Some(&s) => s,
        None => return false,
    };
    if st.non_ws_chars < 15 || st.link_count < 3 {
        return false;
    }
    let ratio = (st.link_non_ws_chars as f64) / (st.non_ws_chars as f64);
    ratio >= 0.8
}
