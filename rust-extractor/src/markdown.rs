use std::collections::HashMap;
use std::sync::LazyLock;

use dom_query::{Document, NodeId, NodeRef};
use regex::Regex;

use crate::{ImageMode, LinkFormat};

static HIGHLIGHT_LANG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"highlight-(?:text|source)-([a-z0-9]+)").unwrap());

#[derive(Debug, Clone, Copy)]
pub struct MarkdownOptions {
    pub link_format: LinkFormat,
    pub image_mode: ImageMode,
}

pub fn render_markdown(doc: &Document, root_id: NodeId, opts: MarkdownOptions) -> String {
    let mut renderer = MdRenderer {
        opts,
        references: Vec::new(),
        ref_map: HashMap::new(),
        list_depth: 0,
        in_table_cell: false,
    };

    let root = doc.tree.get_unchecked(&root_id);
    let mut markdown = renderer.render_node(&root);

    if opts.link_format == LinkFormat::References && !renderer.references.is_empty() {
        markdown.push_str("\n\n---\n### Referências\n");
        for (i, href) in renderer.references.iter().enumerate() {
            if i > 0 {
                markdown.push('\n');
            }
            markdown.push_str(&format!("[{}]: {}", i + 1, href));
        }
    }

    finalize_markdown(&markdown)
}

fn finalize_markdown(raw: &str) -> String {
    // Strip trailing spaces on lines and collapse 3+ consecutive newlines (\n{3,} -> \n\n) in one pass.
    let mut out = String::with_capacity(raw.len());
    let mut empty_lines = 0usize;
    let mut seen_non_empty = false;

    for line in raw.split('\n') {
        let trimmed_end = line.trim_end_matches([' ', '\t']);
        if trimmed_end.is_empty() {
            if seen_non_empty {
                empty_lines += 1;
            }
        } else {
            if seen_non_empty {
                if empty_lines > 0 {
                    out.push_str("\n\n");
                } else {
                    out.push('\n');
                }
            }
            out.push_str(trimmed_end);
            seen_non_empty = true;
            empty_lines = 0;
        }
    }

    out.trim().to_string()
}

struct MdRenderer {
    opts: MarkdownOptions,
    references: Vec<String>,
    ref_map: HashMap<String, usize>,
    list_depth: usize,
    in_table_cell: bool,
}

impl MdRenderer {
    fn render_node(&mut self, node: &NodeRef<'_>) -> String {
        if node.is_text() {
            let text = node.text();
            return collapse_html_whitespace(&text);
        }

        if !node.is_element() {
            // Document / Fragment: render children
            if node.is_document() || node.is_fragment() {
                return self.render_children(node);
            }
            return String::new();
        }

        let tag_tendril = match node.node_name() {
            Some(t) => t,
            None => return String::new(),
        };
        let tag = tag_tendril.as_ref();

        match tag {
            "script" | "style" | "noscript" | "template" | "svg" | "iframe" | "head" | "meta"
            | "link" | "title" => String::new(),

            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                let level = (tag.as_bytes()[1] - b'0') as usize;
                let inner = self.render_children(node);
                let text = collapse_inline_whitespace(&inner);
                if text.is_empty() {
                    return String::new();
                }
                if self.in_table_cell {
                    return text;
                }
                let hashes = "#".repeat(level);
                format!("\n\n{} {}\n\n", hashes, text)
            }

            "p" => {
                let inner = self.render_children(node);
                let trimmed = trim_block_content(&inner);
                if trimmed.is_empty() {
                    return String::new();
                }
                if self.in_table_cell {
                    return format!("{} ", collapse_inline_whitespace(trimmed));
                }
                format!("\n\n{}\n\n", trimmed)
            }

            "br" => {
                if self.in_table_cell {
                    " ".to_string()
                } else {
                    "  \n".to_string()
                }
            }

            "hr" => {
                if self.in_table_cell {
                    " ".to_string()
                } else {
                    "\n\n* * *\n\n".to_string()
                }
            }

            "strong" | "b" => {
                let inner = self.render_children(node);
                wrap_flanking(&inner, "**", "**")
            }

            "em" | "i" => {
                let inner = self.render_children(node);
                wrap_flanking(&inner, "_", "_")
            }

            "del" | "s" | "strike" => {
                let inner = self.render_children(node);
                wrap_flanking(&inner, "~", "~")
            }

            "code" => {
                let raw = node.text();
                if raw.is_empty() {
                    return String::new();
                }
                let cleaned = raw.replace("\r\n", "\n").replace('\n', " ");
                format_inline_code(&cleaned)
            }

            "pre" => self.render_pre(node, None),

            "div" => {
                // Check GitHub highlighted code block: <div class="highlight-source-lang"><pre>
                if let Some(class) = node.class() {
                    if let Some(caps) = HIGHLIGHT_LANG_RE.captures(&class) {
                        if let Some(first_el) = first_element_child(node) {
                            if first_el.node_name().as_deref() == Some("pre") {
                                let lang = caps.get(1).map(|m| m.as_str());
                                return self.render_pre(&first_el, lang);
                            }
                        }
                    }
                }
                self.render_block_container(node)
            }

            "blockquote" => {
                let inner = self.render_children(node);
                let trimmed = inner.trim();
                if trimmed.is_empty() {
                    return String::new();
                }
                if self.in_table_cell {
                    return collapse_inline_whitespace(trimmed);
                }
                let mut out = String::with_capacity(trimmed.len() + 16);
                out.push_str("\n\n");
                for (i, line) in trimmed.lines().enumerate() {
                    if i > 0 {
                        out.push('\n');
                    }
                    if line.trim().is_empty() {
                        out.push('>');
                    } else {
                        out.push_str("> ");
                        out.push_str(line);
                    }
                }
                out.push_str("\n\n");
                out
            }

            "ul" => self.render_list(node, false),
            "ol" => self.render_list(node, true),
            "li" => self.render_list_item(node, "- "),

            "a" => self.render_link(node),
            "img" => self.render_image(node),
            "table" => self.render_table(node),

            "input" => {
                let is_checkbox = node
                    .attr("type")
                    .map(|t| t.eq_ignore_ascii_case("checkbox"))
                    .unwrap_or(false);
                let parent_is_li = node
                    .parent()
                    .and_then(|p| p.node_name())
                    .map(|n| n.as_ref() == "li")
                    .unwrap_or(false);
                if is_checkbox && parent_is_li {
                    if node.has_attr("checked") {
                        "[x] ".to_string()
                    } else {
                        "[ ] ".to_string()
                    }
                } else {
                    String::new()
                }
            }

            "section" | "article" | "main" | "header" | "aside" | "figure" | "figcaption"
            | "dl" | "dt" | "dd" | "address" | "details" | "summary" | "body" | "html" => {
                self.render_block_container(node)
            }

            // Inline / transparent elements
            _ => self.render_children(node),
        }
    }

    fn render_children(&mut self, node: &NodeRef<'_>) -> String {
        let mut out = String::new();
        for child in node.children_it(false) {
            let part = self.render_node(&child);
            if part.is_empty() {
                continue;
            }
            join_markdown_fragments(&mut out, &part);
        }
        out
    }

    fn render_block_container(&mut self, node: &NodeRef<'_>) -> String {
        let inner = self.render_children(node);
        let trimmed = trim_block_content(&inner);
        if trimmed.is_empty() {
            return String::new();
        }
        if self.in_table_cell {
            return format!("{} ", collapse_inline_whitespace(trimmed));
        }
        format!("\n\n{}\n\n", trimmed)
    }

    fn render_pre(&mut self, node: &NodeRef<'_>, lang_override: Option<&str>) -> String {
        let mut lang = lang_override.map(str::to_string).unwrap_or_default();
        let code_text = if let Some(first_el) = first_element_child(node) {
            if first_el.node_name().as_deref() == Some("code") {
                if lang.is_empty() {
                    if let Some(cls) = first_el.class() {
                        lang = extract_code_lang(&cls);
                    }
                }
                first_el.text().to_string()
            } else {
                node.text().to_string()
            }
        } else {
            node.text().to_string()
        };

        if lang.is_empty() {
            if let Some(cls) = node.class() {
                lang = extract_code_lang(&cls);
            }
        }

        let normalized = code_text.replace("\r\n", "\n");
        let body = normalized.strip_suffix('\n').unwrap_or(&normalized);

        if self.in_table_cell {
            return format_inline_code(&body.replace('\n', " "));
        }

        let max_ticks = longest_backtick_run(body);
        let fence_len = max_ticks.max(2) + 1;
        let fence = "`".repeat(fence_len);
        format!("\n\n{}{}\n{}\n{}\n\n", fence, lang, body, fence)
    }

    fn render_list(&mut self, node: &NodeRef<'_>, ordered: bool) -> String {
        let start: usize = if ordered {
            node.attr("start")
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(1)
        } else {
            1
        };

        let is_nested = self.list_depth > 0;
        self.list_depth += 1;

        let mut items: Vec<String> = Vec::new();
        let mut idx = start;

        for child in node.children_it(false) {
            if !child.is_element() {
                continue;
            }
            let name = child.node_name();
            match name.as_deref() {
                Some("li") => {
                    let prefix = if ordered {
                        let p = format!("{}. ", idx);
                        idx += 1;
                        p
                    } else {
                        "- ".to_string()
                    };
                    let item = self.render_list_item(&child, &prefix);
                    if !item.is_empty() {
                        items.push(item);
                    }
                }
                Some("ul") => {
                    let nested = self.render_list(&child, false);
                    if !nested.trim().is_empty() {
                        items.push(indent_lines(nested.trim(), "  "));
                    }
                }
                Some("ol") => {
                    let nested = self.render_list(&child, true);
                    if !nested.trim().is_empty() {
                        items.push(indent_lines(nested.trim(), "  "));
                    }
                }
                _ => {}
            }
        }

        self.list_depth -= 1;

        if items.is_empty() {
            return String::new();
        }

        let joined = items.join("\n");
        if self.in_table_cell {
            return collapse_inline_whitespace(&joined);
        }
        if is_nested {
            format!("\n{}", joined)
        } else {
            format!("\n\n{}\n\n", joined)
        }
    }

    fn render_list_item(&mut self, node: &NodeRef<'_>, prefix: &str) -> String {
        let inner = self.render_children(node);
        let trimmed = inner.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        let indent = " ".repeat(prefix.len());
        let mut out = String::with_capacity(trimmed.len() + prefix.len() + 8);
        for (i, line) in trimmed.lines().enumerate() {
            if i == 0 {
                out.push_str(prefix);
                out.push_str(line.trim_start());
            } else if line.trim().is_empty() {
                out.push('\n');
            } else {
                out.push('\n');
                out.push_str(&indent);
                out.push_str(line);
            }
        }
        out
    }

    fn render_link(&mut self, node: &NodeRef<'_>) -> String {
        let inner = self.render_children(node);
        if self.opts.link_format == LinkFormat::Strip {
            return inner;
        }

        let href = node
            .attr("href")
            .map(|h| h.trim().to_string())
            .unwrap_or_default();
        if href.is_empty() {
            return inner;
        }

        let (lead, core_raw, trail) = split_flanking_whitespace(&inner);
        let core = collapse_inline_whitespace(core_raw);
        if core.is_empty() {
            return String::new();
        }

        match self.opts.link_format {
            LinkFormat::Strip => inner,
            LinkFormat::References => {
                let idx = if let Some(&existing) = self.ref_map.get(&href) {
                    existing
                } else {
                    self.references.push(href.clone());
                    let next = self.references.len();
                    self.ref_map.insert(href, next);
                    next
                };
                format!("{}{} [{}]{}", lead, core, idx, trail)
            }
            LinkFormat::Inline => {
                let title = node
                    .attr("title")
                    .map(|t| t.trim().replace('"', "\\\""))
                    .unwrap_or_default();
                if title.is_empty() {
                    format!("{}[{}]({}){}", lead, core, href, trail)
                } else {
                    format!("{}[{}]({} \"{}\"){}", lead, core, href, title, trail)
                }
            }
        }
    }

    fn render_image(&mut self, node: &NodeRef<'_>) -> String {
        match self.opts.image_mode {
            ImageMode::Ignore => String::new(),
            ImageMode::AltOnly => {
                let alt = node
                    .attr("alt")
                    .map(|a| collapse_inline_whitespace(a.trim()))
                    .unwrap_or_default();
                if alt.is_empty() {
                    String::new()
                } else if self.in_table_cell {
                    format!("*[Imagem: {}]*", alt)
                } else {
                    format!("\n\n> 🖼️ *[Imagem: {}]*\n\n", alt)
                }
            }
            ImageMode::Markdown => {
                let src = node
                    .attr("src")
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if src.is_empty() {
                    return String::new();
                }
                let alt = node
                    .attr("alt")
                    .map(|a| a.replace(['\r', '\n'], " "))
                    .unwrap_or_default();
                format!("![{}]({})", alt, src)
            }
        }
    }

    fn render_table(&mut self, table: &NodeRef<'_>) -> String {
        let rows = collect_table_rows(table);
        if rows.is_empty() {
            // Match extractor.ts table-without-rows rule: never crash, return trimmed content if any.
            let fallback = self.render_children(table);
            let trimmed = fallback.trim();
            if trimmed.is_empty() {
                return String::new();
            }
            return format!("\n\n{}\n\n", trimmed);
        }

        let first_is_heading = is_heading_row(&rows[0]);

        let prev_in_cell = self.in_table_cell;
        self.in_table_cell = true;

        let mut parsed_rows: Vec<(Vec<String>, Vec<&'static str>)> = Vec::with_capacity(rows.len());
        let mut max_cols = 0usize;

        for row in &rows {
            let mut cells: Vec<String> = Vec::new();
            let mut aligns: Vec<&'static str> = Vec::new();
            for child in row.children_it(false) {
                if !child.is_element() {
                    continue;
                }
                let tag = child.node_name();
                if matches!(tag.as_deref(), Some("th") | Some("td")) {
                    let rendered = self.render_children(&child);
                    let cell_text = collapse_inline_whitespace(&rendered).replace('|', "\\|");
                    let align = match child
                        .attr("align")
                        .map(|a| a.trim().to_ascii_lowercase())
                        .as_deref()
                    {
                        Some("left") => ":--",
                        Some("right") => "--:",
                        Some("center") => ":-:",
                        _ => "---",
                    };
                    cells.push(cell_text);
                    aligns.push(align);
                }
            }
            if !cells.is_empty() {
                max_cols = max_cols.max(cells.len());
                parsed_rows.push((cells, aligns));
            }
        }

        self.in_table_cell = prev_in_cell;

        if parsed_rows.is_empty() || max_cols == 0 {
            return String::new();
        }

        // Single-row or single-column layout table without heading row: emit clean text blocks
        if !first_is_heading && (parsed_rows.len() == 1 || max_cols == 1) {
            let parts: Vec<String> = parsed_rows
                .into_iter()
                .flat_map(|(cells, _)| cells)
                .filter(|c| !c.is_empty())
                .collect();
            if parts.is_empty() {
                return String::new();
            }
            return format!("\n\n{}\n\n", parts.join("\n\n"));
        }

        let mut out = String::from("\n\n");
        let (header_cells, header_aligns) = &parsed_rows[0];
        write_table_row(&mut out, header_cells, max_cols);
        out.push('\n');

        // Separator row
        out.push('|');
        for col in 0..max_cols {
            let border = header_aligns.get(col).copied().unwrap_or("---");
            out.push(' ');
            out.push_str(border);
            out.push_str(" |");
        }

        for (cells, _) in parsed_rows.iter().skip(1) {
            out.push('\n');
            write_table_row(&mut out, cells, max_cols);
        }

        out.push_str("\n\n");
        out
    }
}

fn write_table_row(out: &mut String, cells: &[String], col_count: usize) {
    out.push('|');
    for col in 0..col_count {
        out.push(' ');
        if let Some(cell) = cells.get(col) {
            out.push_str(cell);
        }
        out.push_str(" |");
    }
}

fn collect_table_rows<'a>(table: &NodeRef<'a>) -> Vec<NodeRef<'a>> {
    let mut rows = Vec::new();
    for child in table.children_it(false) {
        if !child.is_element() {
            continue;
        }
        match child.node_name().as_deref() {
            Some("tr") => rows.push(child),
            Some("thead") | Some("tbody") | Some("tfoot") => {
                for sub in child.children_it(false) {
                    if sub.is_element() && sub.node_name().as_deref() == Some("tr") {
                        rows.push(sub);
                    }
                }
            }
            _ => {}
        }
    }
    rows
}

fn is_heading_row(tr: &NodeRef<'_>) -> bool {
    let parent = match tr.parent() {
        Some(p) => p,
        None => return false,
    };
    let parent_name = parent.node_name();
    if parent_name.as_deref() == Some("thead") {
        return true;
    }

    // Check if first row of table or first tbody, and all element cells are <th>
    let mut has_cell = false;
    for child in tr.children_it(false) {
        if child.is_element() {
            match child.node_name().as_deref() {
                Some("th") => has_cell = true,
                Some("td") => return false,
                _ => {}
            }
        }
    }
    has_cell
}

fn first_element_child<'a>(node: &NodeRef<'a>) -> Option<NodeRef<'a>> {
    node.children_it(false).find(|c| c.is_element())
}

fn collapse_html_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = false;
    for ch in s.chars() {
        if matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0C') {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

fn collapse_inline_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

fn trim_block_content(s: &str) -> &str {
    s.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r'))
}

fn split_flanking_whitespace(s: &str) -> (&str, &str, &str) {
    let trimmed_start = s.trim_start_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r'));
    let lead_len = s.len() - trimmed_start.len();
    let core = trimmed_start.trim_end_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r'));
    let trail_start = lead_len + core.len();
    let lead = if lead_len > 0 { " " } else { "" };
    let trail = if trail_start < s.len() { " " } else { "" };
    (lead, core, trail)
}

fn wrap_flanking(inner: &str, open: &str, close: &str) -> String {
    let (lead, core, trail) = split_flanking_whitespace(inner);
    if core.is_empty() {
        return if !lead.is_empty() || !trail.is_empty() {
            " ".to_string()
        } else {
            String::new()
        };
    }
    format!("{}{}{}{}{}", lead, open, core, close, trail)
}

fn join_markdown_fragments(out: &mut String, part: &str) {
    if out.is_empty() {
        out.push_str(part);
        return;
    }

    // Avoid redundant spaces adjacent to newlines or double spaces
    if part == " " {
        if out.ends_with([' ', '\n']) {
            return;
        }
        out.push(' ');
        return;
    }

    if part.starts_with('\n') {
        // Trim trailing inline space before block break
        while out.ends_with(' ') && !out.ends_with("  ") {
            out.pop();
        }
        // Avoid piling more than 2 newlines between adjacent blocks
        let existing_nl = out.bytes().rev().take_while(|&b| b == b'\n').count();
        let incoming_nl = part.bytes().take_while(|&b| b == b'\n').count();
        let total = existing_nl + incoming_nl;
        if total > 2 {
            let skip = (total - 2).min(incoming_nl);
            out.push_str(&part[skip..]);
        } else {
            out.push_str(part);
        }
        return;
    }

    if out.ends_with('\n') && part.starts_with(' ') {
        out.push_str(part.trim_start_matches(' '));
        return;
    }

    if out.ends_with(' ') && part.starts_with(' ') {
        out.push_str(&part[1..]);
        return;
    }

    out.push_str(part);
}

fn indent_lines(text: &str, indent: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for (i, line) in text.lines().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        if !line.trim().is_empty() {
            out.push_str(indent);
            out.push_str(line);
        }
    }
    out
}

fn extract_code_lang(class: &str) -> String {
    for token in class.split_ascii_whitespace() {
        if let Some(lang) = token.strip_prefix("language-") {
            if !lang.is_empty() {
                return lang.to_string();
            }
        } else if let Some(lang) = token.strip_prefix("lang-") {
            if !lang.is_empty() {
                return lang.to_string();
            }
        }
    }
    if let Some(caps) = HIGHLIGHT_LANG_RE.captures(class) {
        if let Some(m) = caps.get(1) {
            return m.as_str().to_string();
        }
    }
    String::new()
}

fn longest_backtick_run(s: &str) -> usize {
    let mut max_run = 0;
    let mut cur = 0;
    for b in s.bytes() {
        if b == b'`' {
            cur += 1;
            if cur > max_run {
                max_run = cur;
            }
        } else {
            cur = 0;
        }
    }
    max_run
}

fn format_inline_code(content: &str) -> String {
    let max_run = longest_backtick_run(content);
    let delim = "`".repeat(max_run + 1);
    let needs_pad = content.starts_with('`')
        || content.ends_with('`')
        || (content.starts_with(' ') && content.ends_with(' ') && !content.trim().is_empty());
    if needs_pad {
        format!("{} {} {}", delim, content, delim)
    } else {
        format!("{}{}{}", delim, content, delim)
    }
}
