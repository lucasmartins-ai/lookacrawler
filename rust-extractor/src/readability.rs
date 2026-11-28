use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use dom_query::{Document, NodeId, NodeRef};
use regex::Regex;
use url::Url;

const DEFAULT_N_TOP_CANDIDATES: usize = 5;
const DEFAULT_CHAR_THRESHOLD: usize = 500;

const FLAG_STRIP_UNLIKELYS: u8 = 0x1;
const FLAG_WEIGHT_CLASSES: u8 = 0x2;
const FLAG_CLEAN_CONDITIONALLY: u8 = 0x4;

static UNLIKELY_CANDIDATES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-ad-|ai2html|banner|breadcrumbs|combx|comment|community|cover-wrap|disqus|extra|footer|gdpr|header|legends|menu|related|remark|replies|rss|shoutbox|sidebar|skyscraper|social|sponsor|supplemental|ad-break|agegate|pagination|pager|popup|yom-remote").unwrap()
});

static OK_MAYBE_CANDIDATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)and|article|body|column|content|main|shadow").unwrap());

static POSITIVE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)article|body|content|entry|hentry|h-entry|main|page|pagination|post|text|blog|story").unwrap()
});

static NEGATIVE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-ad-|hidden|^hid$| hid$| hid |^hid |banner|combx|comment|com-|contact|footer|gdpr|masthead|media|meta|outbrain|promo|related|scroll|share|shoutbox|sidebar|skyscraper|sponsor|shopping|tags|widget").unwrap()
});

static BYLINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)byline|author|dateline|writtenby|p-author").unwrap());

static SHARE_ELEMENTS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(\b|_)(share|sharedaddy)(\b|_)").unwrap());

static VIDEOS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)//(www\.)?((dailymotion|youtube|youtube-nocookie|player\.vimeo|v\.qq)\.com|(archive|upload\.wikimedia)\.org|player\.twitch\.tv)").unwrap()
});

static AD_WORDS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(ad(vertising|vertisement)?|pub(licité)?|werb(ung)?|广告|Реклама|Anuncio)$")
        .unwrap()
});

static LOADING_WORDS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^((loading|正在加载|Загрузка|chargement|cargando)(…|\.\.\.)?)$").unwrap()
});

static PERIOD_END_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.( |$)").unwrap());

static DISPLAY_NONE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(^|;)\s*display\s*:\s*none\b").unwrap());

static VISIBILITY_HIDDEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(^|;)\s*visibility\s*:\s*hidden\b").unwrap());

static SRCSET_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\S+)(\s+[\d.]+[xw])?(\s*(?:,|$))").unwrap());

static B64_DATA_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^data:\s*([^\s;,]+)\s*;\s*base64\s*,").unwrap());

static IMG_EXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(jpg|jpeg|png|webp)(\?|$)").unwrap());

const UNLIKELY_ROLES: &[&str] = &[
    "menu",
    "menubar",
    "complementary",
    "navigation",
    "alert",
    "alertdialog",
    "dialog",
];

fn is_div_to_p_elem(tag: &str) -> bool {
    matches!(
        tag,
        "blockquote" | "dl" | "div" | "img" | "ol" | "p" | "pre" | "table" | "ul"
    )
}

fn is_alter_to_div_exception(tag: &str) -> bool {
    matches!(tag, "div" | "article" | "section" | "p" | "ol" | "ul")
}

fn is_default_tag_to_score(tag: &str) -> bool {
    matches!(
        tag,
        "section" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "td" | "pre"
    )
}

fn is_phrasing_tag(tag: &str) -> bool {
    matches!(
        tag,
        "abbr"
            | "audio"
            | "b"
            | "bdo"
            | "br"
            | "button"
            | "cite"
            | "code"
            | "data"
            | "datalist"
            | "dfn"
            | "em"
            | "embed"
            | "i"
            | "img"
            | "input"
            | "kbd"
            | "label"
            | "mark"
            | "math"
            | "meter"
            | "noscript"
            | "object"
            | "output"
            | "progress"
            | "q"
            | "ruby"
            | "samp"
            | "script"
            | "select"
            | "small"
            | "span"
            | "strong"
            | "sub"
            | "sup"
            | "textarea"
            | "time"
            | "var"
            | "wbr"
    )
}

fn is_phrasing_content(node: &NodeRef<'_>) -> bool {
    if node.is_text() {
        return true;
    }
    if !node.is_element() {
        return false;
    }
    match node.node_name().as_deref() {
        Some(tag) if is_phrasing_tag(tag) => true,
        Some("a") | Some("del") | Some("ins") => {
            node.children_it(false).all(|c| is_phrasing_content(&c))
        }
        _ => false,
    }
}

fn is_whitespace_node(node: &NodeRef<'_>) -> bool {
    if node.is_text() {
        return node.text().trim().is_empty();
    }
    node.is_element() && node.node_name().as_deref() == Some("br")
}

fn is_probably_visible(node: &NodeRef<'_>) -> bool {
    if node.has_attr("hidden") {
        return false;
    }
    if let Some(style) = node.attr("style") {
        if DISPLAY_NONE_RE.is_match(&style) || VISIBILITY_HIDDEN_RE.is_match(&style) {
            return false;
        }
    }
    if let Some(aria_hidden) = node.attr("aria-hidden") {
        if aria_hidden.as_ref() == "true" {
            let is_fallback_image = node
                .class()
                .map(|c| c.contains("fallback-image"))
                .unwrap_or(false);
            if !is_fallback_image {
                return false;
            }
        }
    }
    true
}

fn normalized_text_len(node: &NodeRef<'_>) -> usize {
    let mut len = 0usize;
    let mut prev_ws = true; // trims leading whitespace
    let mut pending_space = false;

    for desc in node.descendants_it() {
        if !desc.is_text() {
            continue;
        }
        for ch in desc.text().chars() {
            if ch.is_whitespace() {
                if !prev_ws {
                    pending_space = true;
                    prev_ws = true;
                }
            } else {
                if pending_space {
                    len += 1;
                    pending_space = false;
                }
                len += 1;
                prev_ws = false;
            }
        }
    }
    len
}

fn normalized_text_len_and_commas(node: &NodeRef<'_>) -> (usize, usize) {
    let mut len = 0usize;
    let mut commas = 0usize;
    let mut prev_ws = true;
    let mut pending_space = false;

    for desc in node.descendants_it() {
        if !desc.is_text() {
            continue;
        }
        for ch in desc.text().chars() {
            if ch.is_whitespace() {
                if !prev_ws {
                    pending_space = true;
                    prev_ws = true;
                }
            } else {
                if pending_space {
                    len += 1;
                    pending_space = false;
                }
                len += 1;
                if matches!(
                    ch,
                    ',' | '\u{060C}'
                        | '\u{FE50}'
                        | '\u{FE10}'
                        | '\u{FE11}'
                        | '\u{2E41}'
                        | '\u{2E34}'
                        | '\u{2E32}'
                        | '\u{FF0C}'
                ) {
                    commas += 1;
                }
                prev_ws = false;
            }
        }
    }
    (len, commas)
}

fn normalized_text(node: &NodeRef<'_>) -> String {
    let raw = node.text();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut prev_ws = false;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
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

fn has_ancestor_tag(node: &NodeRef<'_>, tag: &str, max_depth: usize) -> bool {
    let mut cur = node.parent();
    let mut depth = 0;
    while let Some(p) = cur {
        if max_depth > 0 && depth > max_depth {
            return false;
        }
        if p.node_name().as_deref() == Some(tag) {
            return true;
        }
        cur = p.parent();
        depth += 1;
    }
    false
}

fn has_ancestor_data_table(node: &NodeRef<'_>, data_tables: &HashSet<NodeId>) -> bool {
    let mut cur = node.parent();
    while let Some(p) = cur {
        if p.node_name().as_deref() == Some("table") && data_tables.contains(&p.id) {
            return true;
        }
        cur = p.parent();
    }
    false
}

fn get_link_density(node: &NodeRef<'_>) -> f64 {
    let text_len = normalized_text_len(node);
    if text_len == 0 {
        return 0.0;
    }
    let mut link_len = 0.0_f64;
    for desc in node.descendants_it() {
        if desc.is_element() && desc.node_name().as_deref() == Some("a") {
            let coeff = match desc.attr("href") {
                Some(h) if h.starts_with('#') && h.len() > 1 => 0.3,
                _ => 1.0,
            };
            link_len += (normalized_text_len(&desc) as f64) * coeff;
        }
    }
    link_len / (text_len as f64)
}

fn get_class_weight(node: &NodeRef<'_>, flags: u8) -> i32 {
    if flags & FLAG_WEIGHT_CLASSES == 0 {
        return 0;
    }
    let mut weight = 0;
    if let Some(cls) = node.class() {
        if !cls.is_empty() {
            if NEGATIVE_RE.is_match(&cls) {
                weight -= 25;
            }
            if POSITIVE_RE.is_match(&cls) {
                weight += 25;
            }
        }
    }
    if let Some(id) = node.id_attr() {
        if !id.is_empty() {
            if NEGATIVE_RE.is_match(&id) {
                weight -= 25;
            }
            if POSITIVE_RE.is_match(&id) {
                weight += 25;
            }
        }
    }
    weight
}

fn init_node_score(node: &NodeRef<'_>, flags: u8) -> f64 {
    let mut score = match node.node_name().as_deref() {
        Some("div") => 5.0,
        Some("pre") | Some("td") | Some("blockquote") => 3.0,
        Some("address") | Some("ol") | Some("ul") | Some("dl") | Some("dd") | Some("dt")
        | Some("li") | Some("form") => -3.0,
        Some("h1") | Some("h2") | Some("h3") | Some("h4") | Some("h5") | Some("h6")
        | Some("th") => -5.0,
        _ => 0.0,
    };
    score += get_class_weight(node, flags) as f64;
    score
}

fn is_element_without_content(node: &NodeRef<'_>) -> bool {
    if !node.is_element() {
        return false;
    }
    if !node.text().trim().is_empty() {
        return false;
    }
    let mut elem_children = 0usize;
    let mut br_hr_children = 0usize;
    for child in node.children_it(false) {
        if child.is_element() {
            elem_children += 1;
            if matches!(child.node_name().as_deref(), Some("br") | Some("hr")) {
                br_hr_children += 1;
            }
        }
    }
    elem_children == 0 || elem_children == br_hr_children
}

fn has_single_tag_inside_element(node: &NodeRef<'_>, tag: &str) -> bool {
    let mut elem_count = 0usize;
    let mut matched = false;
    for child in node.children_it(false) {
        if child.is_element() {
            elem_count += 1;
            if elem_count > 1 {
                return false;
            }
            matched = child.node_name().as_deref() == Some(tag);
        } else if child.is_text() && !child.text().trim().is_empty() {
            return false;
        }
    }
    elem_count == 1 && matched
}

fn has_child_block_element(node: &NodeRef<'_>) -> bool {
    for desc in node.descendants_it() {
        if desc.is_element() {
            if let Some(tag) = desc.node_name() {
                if is_div_to_p_elem(&tag) {
                    return true;
                }
            }
        }
    }
    false
}

fn extract_document_title(doc: &Document) -> String {
    for desc in doc.root().descendants_it() {
        if desc.is_element() && desc.node_name().as_deref() == Some("title") {
            if !has_ancestor_tag(&desc, "svg", 5) {
                return normalized_text(&desc);
            }
        }
    }
    String::new()
}

fn is_valid_byline(node: &NodeRef<'_>, match_string: &str) -> bool {
    let rel = node.attr("rel");
    let itemprop = node.attr("itemprop");
    let matches_attr = rel.as_deref() == Some("author")
        || itemprop
            .as_deref()
            .map(|v| v.contains("author"))
            .unwrap_or(false)
        || BYLINE_RE.is_match(match_string);
    if !matches_attr {
        return false;
    }
    let text = node.text();
    let trimmed = text.trim();
    let len = trimmed.chars().count();
    len > 0 && len < 100
}

fn header_duplicates_title(node: &NodeRef<'_>, article_title: &str) -> bool {
    if article_title.is_empty() {
        return false;
    }
    if !matches!(node.node_name().as_deref(), Some("h1") | Some("h2")) {
        return false;
    }
    let heading = normalized_text(node);
    if heading.is_empty() {
        return false;
    }
    text_similarity(article_title, &heading) > 0.75
}

fn text_similarity(a: &str, b: &str) -> f64 {
    let tokens_a: HashSet<String> = a
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let tokens_b: Vec<String> = b
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if tokens_a.is_empty() || tokens_b.is_empty() {
        return 0.0;
    }
    let mut uniq_b_len = 0usize;
    let mut total_b_len = 0usize;
    for tok in &tokens_b {
        total_b_len += tok.len() + 1;
        if !tokens_a.contains(tok) {
            uniq_b_len += tok.len() + 1;
        }
    }
    if total_b_len == 0 {
        return 0.0;
    }
    1.0 - (uniq_b_len as f64) / (total_b_len as f64)
}

fn element_children<'a>(node: &NodeRef<'a>) -> Vec<NodeRef<'a>> {
    node.children_it(false).filter(|c| c.is_element()).collect()
}

fn get_all_with_tags<'a>(root: &NodeRef<'a>, tags: &[&str]) -> Vec<NodeRef<'a>> {
    root.descendants_it()
        .filter(|n| {
            n.is_element()
                && n.node_name()
                    .as_deref()
                    .map(|t| tags.contains(&t))
                    .unwrap_or(false)
        })
        .collect()
}

fn mark_data_tables(root: &NodeRef<'_>) -> HashSet<NodeId> {
    let mut data_tables = HashSet::new();
    let tables = get_all_with_tags(root, &["table"]);
    for table in tables {
        if table.attr("role").as_deref() == Some("presentation") {
            continue;
        }
        if table.attr("datatable").as_deref() == Some("0") {
            continue;
        }
        if table.has_attr("summary") {
            data_tables.insert(table.id);
            continue;
        }
        let has_caption = get_all_with_tags(&table, &["caption"])
            .iter()
            .any(|c| c.first_child().is_some());
        if has_caption {
            data_tables.insert(table.id);
            continue;
        }
        if !get_all_with_tags(&table, &["col", "colgroup", "tfoot", "thead", "th"]).is_empty() {
            data_tables.insert(table.id);
            continue;
        }
        // Nested tables -> layout table
        if !get_all_with_tags(&table, &["table"]).is_empty() {
            continue;
        }
        let (rows, cols) = get_row_and_column_count(&table);
        if cols <= 1 || rows <= 1 {
            continue;
        }
        if rows >= 10 || cols > 4 || rows * cols > 10 {
            data_tables.insert(table.id);
        }
    }
    data_tables
}

fn get_row_and_column_count(table: &NodeRef<'_>) -> (usize, usize) {
    let mut rows = 0usize;
    let mut cols = 0usize;
    for tr in get_all_with_tags(table, &["tr"]) {
        let rowspan = tr
            .attr("rowspan")
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(1);
        rows += rowspan;

        let mut row_cols = 0usize;
        for td in get_all_with_tags(&tr, &["td"]) {
            let colspan = td
                .attr("colspan")
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|&n| n > 0)
                .unwrap_or(1);
            row_cols += colspan;
        }
        cols = cols.max(row_cols);
    }
    (rows, cols)
}

fn fix_lazy_images(root: &NodeRef<'_>) {
    for elem in get_all_with_tags(root, &["img", "picture", "figure"]) {
        if let Some(src) = elem.attr("src") {
            if let Some(caps) = B64_DATA_URL_RE.captures(&src) {
                let mime = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                if !mime.eq_ignore_ascii_case("image/svg+xml") {
                    let has_other_img_attr = elem.attrs().iter().any(|a| {
                        let name = a.name.local.as_ref();
                        name != "src" && IMG_EXT_RE.is_match(&a.value)
                    });
                    if has_other_img_attr {
                        let b64_len = src.len().saturating_sub(caps[0].len());
                        if b64_len < 133 {
                            elem.remove_attr("src");
                        }
                    }
                }
            }
        }

        let has_src = elem
            .attr("src")
            .map(|s| !s.is_empty() && !s.to_ascii_lowercase().contains("null"))
            .unwrap_or(false);
        let has_srcset = elem
            .attr("srcset")
            .map(|s| !s.is_empty() && !s.to_ascii_lowercase().contains("null"))
            .unwrap_or(false);
        if has_src || has_srcset {
            continue;
        }

        if elem.node_name().as_deref() == Some("img") {
            let attrs = elem.attrs();
            for attr in attrs {
                let name = attr.name.local.as_ref();
                if matches!(name, "src" | "srcset" | "alt") {
                    continue;
                }
                let val = attr.value.as_ref();
                if name == "data-src" || name == "data-original" || IMG_EXT_RE.is_match(val) {
                    if !val.trim().is_empty() && !val.contains(' ') {
                        elem.set_attr("src", val.trim());
                        break;
                    }
                }
            }
        }
    }
}

fn is_allowed_video_embed(elem: &NodeRef<'_>) -> bool {
    for attr in elem.attrs() {
        if VIDEOS_RE.is_match(&attr.value) {
            return true;
        }
    }
    false
}

fn clean_tag(root: &NodeRef<'_>, tag: &str) {
    let is_embed = matches!(tag, "object" | "embed" | "iframe");
    let nodes = get_all_with_tags(root, &[tag]);
    for node in nodes.into_iter().rev() {
        if is_embed && is_allowed_video_embed(&node) {
            continue;
        }
        node.remove_from_parent();
    }
}

fn clean_headers(root: &NodeRef<'_>, flags: u8) {
    let nodes = get_all_with_tags(root, &["h1", "h2"]);
    for node in nodes.into_iter().rev() {
        if get_class_weight(&node, flags) < 0 {
            node.remove_from_parent();
        }
    }
}

fn clean_conditionally(root: &NodeRef<'_>, tag: &str, flags: u8, data_tables: &HashSet<NodeId>) {
    if flags & FLAG_CLEAN_CONDITIONALLY == 0 {
        return;
    }
    let nodes = get_all_with_tags(root, &[tag]);
    for node in nodes.into_iter().rev() {
        if node.parent().is_none() {
            continue;
        }

        if tag == "table" && data_tables.contains(&node.id) {
            continue;
        }
        if has_ancestor_data_table(&node, data_tables) {
            continue;
        }
        if has_ancestor_tag(&node, "code", 3) {
            continue;
        }

        let weight = get_class_weight(&node, flags);

        // Single-pass subtree scan for all conditional cleaning metrics
        let mut has_data_table = false;
        let mut has_allowed_video = false;
        let mut p_count = 0isize;
        let mut img_count = 0isize;
        let mut total_li_count = 0isize;
        let mut input_count = 0isize;
        let mut embed_count = 0usize;
        let mut list_text_len = 0usize;
        let mut heading_text_len = 0usize;
        let mut textish_text_len = 0usize;
        let mut link_len = 0.0_f64;

        for desc in node.descendants_it() {
            if !desc.is_element() {
                continue;
            }
            let dtag = match desc.node_name() {
                Some(t) => t,
                None => continue,
            };
            match dtag.as_ref() {
                "table" => {
                    if data_tables.contains(&desc.id) {
                        has_data_table = true;
                        break;
                    }
                    textish_text_len += normalized_text_len(&desc);
                }
                "p" => {
                    p_count += 1;
                    textish_text_len += normalized_text_len(&desc);
                }
                "img" => {
                    img_count += 1;
                }
                "li" => {
                    total_li_count += 1;
                    textish_text_len += normalized_text_len(&desc);
                }
                "input" => {
                    input_count += 1;
                }
                "ul" | "ol" => {
                    let l = normalized_text_len(&desc);
                    list_text_len += l;
                    textish_text_len += l;
                }
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                    heading_text_len += normalized_text_len(&desc);
                }
                "span" | "td" | "blockquote" | "dl" | "div" | "pre" => {
                    textish_text_len += normalized_text_len(&desc);
                }
                "a" => {
                    let coeff = match desc.attr("href") {
                        Some(h) if h.starts_with('#') && h.len() > 1 => 0.3,
                        _ => 1.0,
                    };
                    link_len += (normalized_text_len(&desc) as f64) * coeff;
                }
                "object" | "embed" | "iframe" => {
                    if is_allowed_video_embed(&desc) {
                        has_allowed_video = true;
                    } else {
                        embed_count += 1;
                    }
                }
                _ => {}
            }
        }

        if has_data_table {
            continue;
        }

        if weight < 0 {
            node.remove_from_parent();
            continue;
        }

        let (content_len, commas) = normalized_text_len_and_commas(&node);
        if commas < 10 {
            if has_allowed_video {
                continue;
            }

            if content_len > 0 && content_len <= 32 {
                let inner_text = normalized_text(&node);
                if AD_WORDS_RE.is_match(&inner_text) || LOADING_WORDS_RE.is_match(&inner_text) {
                    node.remove_from_parent();
                    continue;
                }
            }

            let mut is_list = tag == "ul" || tag == "ol";
            if !is_list && content_len > 0 {
                is_list = (list_text_len as f64) / (content_len as f64) > 0.9;
            }

            let li_count = total_li_count - 100;
            let heading_density = if content_len == 0 {
                0.0
            } else {
                (heading_text_len as f64) / (content_len as f64)
            };
            let link_density = if content_len == 0 {
                0.0
            } else {
                link_len / (content_len as f64)
            };
            let text_density = if content_len == 0 {
                0.0
            } else {
                (textish_text_len as f64) / (content_len as f64)
            };
            let is_figure_child = has_ancestor_tag(&node, "figure", 3);

            let mut should_remove = false;
            if !is_figure_child && img_count > 1 && (p_count as f64) / (img_count as f64) < 0.5 {
                should_remove = true;
            }
            if !is_list && li_count > p_count {
                should_remove = true;
            }
            if input_count > (p_count / 3) {
                should_remove = true;
            }
            if !is_list
                && !is_figure_child
                && heading_density < 0.9
                && content_len < 25
                && (img_count == 0 || img_count > 2)
                && link_density > 0.0
            {
                should_remove = true;
            }
            if !is_list && weight < 25 && link_density > 0.2 {
                should_remove = true;
            }
            if weight >= 25 && link_density > 0.5 {
                should_remove = true;
            }
            if (embed_count == 1 && content_len < 75) || embed_count > 1 {
                should_remove = true;
            }
            if img_count == 0 && text_density == 0.0 {
                should_remove = true;
            }

            if is_list && should_remove {
                let simple_children = element_children(&node)
                    .iter()
                    .all(|ch| element_children(ch).len() <= 1);
                if simple_children && img_count == total_li_count && total_li_count > 0 {
                    should_remove = false;
                }
            }

            if should_remove {
                node.remove_from_parent();
            }
        }
    }
}

fn prep_article(article: &NodeRef<'_>, flags: u8) {
    let data_tables = mark_data_tables(article);
    fix_lazy_images(article);

    clean_conditionally(article, "form", flags, &data_tables);
    clean_conditionally(article, "fieldset", flags, &data_tables);
    clean_tag(article, "object");
    clean_tag(article, "embed");
    clean_tag(article, "footer");
    clean_tag(article, "link");
    clean_tag(article, "aside");

    // Clean share elements from children of article
    for top_child in element_children(article) {
        let mut to_remove = Vec::new();
        for desc in top_child.descendants_it() {
            if !desc.is_element() {
                continue;
            }
            let cls = desc.class().unwrap_or_default();
            let id = desc.id_attr().unwrap_or_default();
            if !cls.is_empty() || !id.is_empty() {
                let ms = format!("{} {}", cls, id);
                if SHARE_ELEMENTS_RE.is_match(&ms)
                    && desc.text().chars().count() < DEFAULT_CHAR_THRESHOLD
                {
                    to_remove.push(desc);
                }
            }
        }
        for n in to_remove.into_iter().rev() {
            n.remove_from_parent();
        }
    }

    clean_tag(article, "iframe");
    clean_tag(article, "input");
    clean_tag(article, "textarea");
    clean_tag(article, "select");
    clean_tag(article, "button");
    clean_headers(article, flags);

    clean_conditionally(article, "table", flags, &data_tables);
    clean_conditionally(article, "ul", flags, &data_tables);
    clean_conditionally(article, "div", flags, &data_tables);

    // Replace H1 with H2 (Readability convention)
    for h1 in get_all_with_tags(article, &["h1"]) {
        h1.rename("h2");
    }

    // Remove empty <p>
    for p in get_all_with_tags(article, &["p"]).into_iter().rev() {
        let has_media = !get_all_with_tags(&p, &["img", "embed", "object", "iframe"]).is_empty();
        if !has_media && p.text().trim().is_empty() {
            p.remove_from_parent();
        }
    }

    // Remove <br> immediately before <p>
    for br in get_all_with_tags(article, &["br"]).into_iter().rev() {
        let mut next = br.next_sibling();
        while let Some(n) = next {
            if n.is_text() && n.text().trim().is_empty() {
                next = n.next_sibling();
                continue;
            }
            if n.is_element() && n.node_name().as_deref() == Some("p") {
                br.remove_from_parent();
            }
            break;
        }
    }

    // Unwrap single-cell tables
    for table in get_all_with_tags(article, &["table"]).into_iter().rev() {
        if table.parent().is_none() {
            continue;
        }
        let tbody = if has_single_tag_inside_element(&table, "tbody") {
            element_children(&table).into_iter().next().unwrap()
        } else {
            table
        };
        if has_single_tag_inside_element(&tbody, "tr") {
            let row = element_children(&tbody).into_iter().next().unwrap();
            if has_single_tag_inside_element(&row, "td") {
                let cell = element_children(&row).into_iter().next().unwrap();
                let new_tag = if cell.children_it(false).all(|c| is_phrasing_content(&c)) {
                    "p"
                } else {
                    "div"
                };
                cell.rename(new_tag);
                table.replace_with(&cell);
            }
        }
    }
}

fn fix_relative_uris(doc: &Document, article: &NodeRef<'_>, document_uri: &Url, base_uri: &Url) {
    let same_base = base_uri.as_str() == document_uri.as_str();
    let to_abs = |uri: &str| -> String {
        if same_base && uri.starts_with('#') {
            return uri.to_string();
        }
        match base_uri.join(uri) {
            Ok(resolved) => resolved.to_string(),
            Err(_) => uri.to_string(),
        }
    };

    for link in get_all_with_tags(article, &["a"]).into_iter().rev() {
        if let Some(href) = link.attr("href") {
            if href.starts_with("javascript:") {
                let children: Vec<_> = link.children_it(false).collect();
                if children.len() == 1 && children[0].is_text() {
                    let txt = doc.tree.new_text(link.text());
                    link.replace_with(&txt);
                } else {
                    let span = doc.tree.new_element("span");
                    for ch in children {
                        span.append_child(&ch);
                    }
                    link.replace_with(&span);
                }
            } else {
                let resolved = to_abs(&href);
                if resolved != href.as_ref() {
                    link.set_attr("href", &resolved);
                }
            }
        }
    }

    for media in get_all_with_tags(
        article,
        &["img", "picture", "figure", "video", "audio", "source"],
    ) {
        if let Some(src) = media.attr("src") {
            if !src.starts_with("data:") {
                let resolved = to_abs(&src);
                if resolved != src.as_ref() {
                    media.set_attr("src", &resolved);
                }
            }
        }
        if let Some(poster) = media.attr("poster") {
            let resolved = to_abs(&poster);
            if resolved != poster.as_ref() {
                media.set_attr("poster", &resolved);
            }
        }
        if let Some(srcset) = media.attr("srcset") {
            let replaced = SRCSET_RE.replace_all(&srcset, |caps: &regex::Captures<'_>| {
                let u = to_abs(&caps[1]);
                let desc = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                let sep = caps.get(3).map(|m| m.as_str()).unwrap_or("");
                format!("{}{}{}", u, desc, sep)
            });
            if replaced.as_ref() != srcset.as_ref() {
                media.set_attr("srcset", &replaced);
            }
        }
    }
}

fn grab_article_once(
    doc: &Document,
    article_title: &str,
    flags: u8,
) -> Option<(NodeId, usize)> {
    let body = doc.body()?;
    let strip_unlikelys = (flags & FLAG_STRIP_UNLIKELYS) != 0;

    let mut elements_to_score: Vec<NodeId> = Vec::new();
    let mut found_byline = false;
    let mut should_remove_title_header = true;

    // Walk element tree pre-order using an explicit stack (safe under removal)
    let mut stack: Vec<NodeId> = vec![body.id];
    while let Some(node_id) = stack.pop() {
        let node = doc.tree.get_unchecked(&node_id);
        if node.parent().is_none() && node_id != body.id {
            continue;
        }
        if !node.is_element() {
            continue;
        }

        let tag_t = match node.node_name() {
            Some(t) => t,
            None => continue,
        };
        let tag = tag_t.as_ref();

        if node_id != body.id {
            if !is_probably_visible(&node) {
                node.remove_from_parent();
                continue;
            }
            if node.attr("aria-modal").as_deref() == Some("true")
                && node.attr("role").as_deref() == Some("dialog")
            {
                node.remove_from_parent();
                continue;
            }

            let cls = node.class().unwrap_or_default();
            let id_attr = node.id_attr().unwrap_or_default();
            let match_string = if cls.is_empty() && id_attr.is_empty() {
                String::new()
            } else {
                format!("{} {}", cls, id_attr)
            };

            if !found_byline && is_valid_byline(&node, &match_string) {
                found_byline = true;
                node.remove_from_parent();
                continue;
            }

            if should_remove_title_header && header_duplicates_title(&node, article_title) {
                should_remove_title_header = false;
                node.remove_from_parent();
                continue;
            }

            if strip_unlikelys {
                if !match_string.is_empty()
                    && UNLIKELY_CANDIDATES.is_match(&match_string)
                    && !OK_MAYBE_CANDIDATE.is_match(&match_string)
                    && !has_ancestor_tag(&node, "table", 3)
                    && !has_ancestor_tag(&node, "code", 3)
                    && tag != "body"
                    && tag != "a"
                {
                    node.remove_from_parent();
                    continue;
                }
                if let Some(role) = node.attr("role") {
                    if UNLIKELY_ROLES.contains(&role.as_ref()) {
                        node.remove_from_parent();
                        continue;
                    }
                }
            }

            if matches!(
                tag,
                "div" | "section" | "header" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
            ) && is_element_without_content(&node)
            {
                node.remove_from_parent();
                continue;
            }
        }

        if is_default_tag_to_score(tag) {
            elements_to_score.push(node_id);
        }

        // Convert DIVs without block children into P (or unwrap single-P div)
        let mut active_id = node_id;
        if tag == "div" && node_id != body.id {
            // Wrap phrasing runs in <p>
            let children: Vec<NodeId> = node.children_it(false).map(|c| c.id).collect();
            let mut current_p: Option<NodeId> = None;
            for ch_id in children {
                let ch = doc.tree.get_unchecked(&ch_id);
                if is_phrasing_content(&ch) {
                    if let Some(p_id) = current_p {
                        doc.tree.get_unchecked(&p_id).append_child(&ch);
                    } else if !is_whitespace_node(&ch) {
                        let p = doc.tree.new_element("p");
                        ch.replace_with(&p);
                        p.append_child(&ch);
                        current_p = Some(p.id);
                    }
                } else if let Some(p_id) = current_p {
                    let p = doc.tree.get_unchecked(&p_id);
                    while let Some(last) = p.last_child() {
                        if is_whitespace_node(&last) {
                            last.remove_from_parent();
                        } else {
                            break;
                        }
                    }
                    current_p = None;
                }
            }

            let cur_node = doc.tree.get_unchecked(&node_id);
            if has_single_tag_inside_element(&cur_node, "p") && get_link_density(&cur_node) < 0.25
            {
                if let Some(p_child) = element_children(&cur_node).into_iter().next() {
                    cur_node.replace_with(&p_child);
                    active_id = p_child.id;
                    elements_to_score.push(active_id);
                }
            } else if !has_child_block_element(&cur_node) {
                cur_node.rename("p");
                elements_to_score.push(node_id);
            }
        }

        let active_node = doc.tree.get_unchecked(&active_id);
        let child_ids: Vec<NodeId> = active_node
            .children_it(true)
            .filter(|c| c.is_element())
            .map(|c| c.id)
            .collect();
        stack.extend(child_ids);
    }

    // Score paragraphs and propagate to ancestors
    let mut scores: HashMap<NodeId, f64> = HashMap::new();
    let mut candidates: Vec<NodeId> = Vec::new();

    for elem_id in elements_to_score {
        let elem = doc.tree.get_unchecked(&elem_id);
        if elem.parent().is_none() {
            continue;
        }
        let (text_len, commas) = normalized_text_len_and_commas(&elem);
        if text_len < 25 {
            continue;
        }

        // Collect up to 5 element ancestors
        let mut ancestors: Vec<NodeId> = Vec::with_capacity(5);
        let mut cur = elem.parent();
        while let Some(p) = cur {
            if !p.is_element() {
                break;
            }
            ancestors.push(p.id);
            if ancestors.len() >= 5 {
                break;
            }
            cur = p.parent();
        }
        if ancestors.is_empty() {
            continue;
        }

        let mut content_score = 1.0;
        content_score += (commas + 1) as f64;
        content_score += ((text_len / 100).min(3)) as f64;

        for (level, &anc_id) in ancestors.iter().enumerate() {
            let anc = doc.tree.get_unchecked(&anc_id);
            if anc.parent().map(|p| !p.is_element()).unwrap_or(true) {
                continue;
            }
            if !scores.contains_key(&anc_id) {
                scores.insert(anc_id, init_node_score(&anc, flags));
                candidates.push(anc_id);
            }
            let divider = match level {
                0 => 1.0,
                1 => 2.0,
                _ => (level * 3) as f64,
            };
            if let Some(s) = scores.get_mut(&anc_id) {
                *s += content_score / divider;
            }
        }
    }

    // Scale candidate scores by link density and pick top N
    let mut top_candidates: Vec<(NodeId, f64)> = Vec::with_capacity(DEFAULT_N_TOP_CANDIDATES + 1);
    for cand_id in candidates {
        let cand = doc.tree.get_unchecked(&cand_id);
        let raw_score = scores.get(&cand_id).copied().unwrap_or(0.0);
        let scaled = raw_score * (1.0 - get_link_density(&cand));
        scores.insert(cand_id, scaled);

        let pos = top_candidates
            .iter()
            .position(|&(_, s)| scaled > s)
            .unwrap_or(top_candidates.len());
        if pos < DEFAULT_N_TOP_CANDIDATES {
            top_candidates.insert(pos, (cand_id, scaled));
            if top_candidates.len() > DEFAULT_N_TOP_CANDIDATES {
                top_candidates.pop();
            }
        }
    }

    let mut top_candidate_id = top_candidates.first().map(|&(id, _)| id);
    let mut needed_to_create = false;

    let body_id = body.id;
    let is_none_or_body = match top_candidate_id {
        None => true,
        Some(id) => id == body_id || doc.tree.get_unchecked(&id).node_name().as_deref() == Some("body"),
    };

    let chosen_top_id = if is_none_or_body {
        let wrapper = doc.tree.new_element("div");
        needed_to_create = true;
        let body_children: Vec<NodeId> = body.children_it(false).map(|c| c.id).collect();
        for ch_id in body_children {
            wrapper.append_child(&doc.tree.get_unchecked(&ch_id));
        }
        body.append_child(&wrapper);
        scores.insert(wrapper.id, init_node_score(&wrapper, flags));
        wrapper.id
    } else {
        let mut top_id = top_candidate_id.take().unwrap();
        let top_score = scores.get(&top_id).copied().unwrap_or(0.0);

        // Check if >= 3 alternative top candidates share a common ancestor
        if top_score > 0.0 {
            let mut alt_ancestors: Vec<HashSet<NodeId>> = Vec::new();
            for &(cand_id, cand_score) in top_candidates.iter().skip(1) {
                if cand_score / top_score >= 0.75 {
                    let set: HashSet<NodeId> = doc
                        .tree
                        .get_unchecked(&cand_id)
                        .ancestors_it(None)
                        .map(|a| a.id)
                        .collect();
                    alt_ancestors.push(set);
                }
            }
            if alt_ancestors.len() >= 3 {
                let mut parent = doc.tree.get_unchecked(&top_id).parent();
                while let Some(p) = parent {
                    if p.id == body_id || !p.is_element() {
                        break;
                    }
                    let count = alt_ancestors.iter().filter(|set| set.contains(&p.id)).count();
                    if count >= 3 {
                        top_id = p.id;
                        break;
                    }
                    parent = p.parent();
                }
            }
        }

        if !scores.contains_key(&top_id) {
            let t = doc.tree.get_unchecked(&top_id);
            scores.insert(top_id, init_node_score(&t, flags));
        }

        // Climb up if parent score increases
        let mut last_score = scores.get(&top_id).copied().unwrap_or(0.0);
        let score_threshold = last_score / 3.0;
        let mut parent = doc.tree.get_unchecked(&top_id).parent();
        while let Some(p) = parent {
            if p.id == body_id || !p.is_element() {
                break;
            }
            if let Some(&ps) = scores.get(&p.id) {
                if ps < score_threshold {
                    break;
                }
                if ps > last_score {
                    top_id = p.id;
                    break;
                }
                last_score = ps;
            }
            parent = p.parent();
        }

        // Lift if top candidate is only element child of its parent
        loop {
            let p = match doc.tree.get_unchecked(&top_id).parent() {
                Some(p) if p.is_element() && p.id != body_id => p,
                _ => break,
            };
            if element_children(&p).len() == 1 {
                top_id = p.id;
            } else {
                break;
            }
        }

        if !scores.contains_key(&top_id) {
            let t = doc.tree.get_unchecked(&top_id);
            scores.insert(top_id, init_node_score(&t, flags));
        }
        top_id
    };

    // Assemble siblings into article_content
    let article_content = doc.tree.new_element("div");
    let top_score = scores.get(&chosen_top_id).copied().unwrap_or(0.0);
    let sibling_threshold = (top_score * 0.2).max(10.0);
    let top_class = doc
        .tree
        .get_unchecked(&chosen_top_id)
        .class()
        .unwrap_or_default();

    if let Some(parent_of_top) = doc.tree.get_unchecked(&chosen_top_id).parent() {
        let siblings = element_children(&parent_of_top);
        for sibling in siblings {
            let mut append = false;
            if sibling.id == chosen_top_id {
                append = true;
            } else {
                let mut bonus = 0.0;
                if !top_class.is_empty() && sibling.class().as_deref() == Some(top_class.as_ref())
                {
                    bonus += top_score * 0.2;
                }
                if let Some(&sib_score) = scores.get(&sibling.id) {
                    if sib_score + bonus >= sibling_threshold {
                        append = true;
                    }
                } else if sibling.node_name().as_deref() == Some("p") {
                    let ld = get_link_density(&sibling);
                    let content = normalized_text(&sibling);
                    let len = content.chars().count();
                    if len > 80 && ld < 0.25 {
                        append = true;
                    } else if len > 0 && len < 80 && ld == 0.0 && PERIOD_END_RE.is_match(&content)
                    {
                        append = true;
                    }
                }
            }

            if append {
                if let Some(tag) = sibling.node_name() {
                    if !is_alter_to_div_exception(&tag) {
                        sibling.rename("div");
                    }
                }
                article_content.append_child(&sibling);
            }
        }
    } else if needed_to_create {
        article_content.append_child(&doc.tree.get_unchecked(&chosen_top_id));
    }

    prep_article(&article_content, flags);

    let text_len = normalized_text_len(&article_content);
    Some((article_content.id, text_len))
}

/// Run Mozilla Readability heuristics directly on `doc`, returning the mutated document
/// and the root `NodeId` of the extracted article (zero HTML serialization/re-parsing).
pub fn extract_article(
    doc: &Document,
    document_uri: &Url,
    base_uri: &Url,
) -> Option<(Document, NodeId)> {
    let article_title = extract_document_title(doc);

    let flag_schedule = [
        FLAG_STRIP_UNLIKELYS | FLAG_WEIGHT_CLASSES | FLAG_CLEAN_CONDITIONALLY,
        FLAG_WEIGHT_CLASSES | FLAG_CLEAN_CONDITIONALLY,
        FLAG_CLEAN_CONDITIONALLY,
        0,
    ];

    let mut best: Option<(Document, NodeId, usize)> = None;

    for &flags in &flag_schedule {
        let working = doc.clone();
        if let Some((article_id, text_len)) = grab_article_once(&working, &article_title, flags) {
            if text_len >= DEFAULT_CHAR_THRESHOLD {
                let article_node = working.tree.get_unchecked(&article_id);
                fix_relative_uris(&working, &article_node, document_uri, base_uri);
                return Some((working, article_id));
            }
            let is_better = match &best {
                None => text_len > 0,
                Some((_, _, best_len)) => text_len > *best_len,
            };
            if is_better {
                best = Some((working, article_id, text_len));
            }
        }
    }

    if let Some((working, article_id, text_len)) = best {
        if text_len > 0 {
            let article_node = working.tree.get_unchecked(&article_id);
            fix_relative_uris(&working, &article_node, document_uri, base_uri);
            return Some((working, article_id));
        }
    }

    None
}
