pub mod markdown;
pub mod pipeline;
pub mod readability;

use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::panic::{catch_unwind, AssertUnwindSafe};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkFormat {
    #[default]
    Inline,
    References,
    Strip,
}

impl LinkFormat {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::References,
            2 => Self::Strip,
            _ => Self::Inline,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageMode {
    #[default]
    Ignore,
    AltOnly,
    Markdown,
}

impl ImageMode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::AltOnly,
            2 => Self::Markdown,
            _ => Self::Ignore,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractOptions {
    pub url: String,
    #[serde(default)]
    pub css_selector: Option<String>,
    #[serde(default)]
    pub link_format: LinkFormat,
    #[serde(default)]
    pub image_mode: ImageMode,
}

#[derive(Debug)]
pub enum ExtractError {
    DelegateToTs(String),
    InvalidInput(String),
}

impl std::fmt::Display for ExtractError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExtractError::DelegateToTs(m) => write!(f, "delegate: {}", m),
            ExtractError::InvalidInput(m) => write!(f, "invalid input: {}", m),
        }
    }
}

impl std::error::Error for ExtractError {}

pub fn extract_markdown(raw_html: &str, options: &ExtractOptions) -> Result<String, ExtractError> {
    pipeline::process_html_to_markdown(raw_html, options)
}

pub const FFI_STATUS_OK: u8 = 0;
pub const FFI_STATUS_DELEGATE: u8 = 1;
pub const FFI_STATUS_ERROR: u8 = 2;

fn string_to_c_raw(s: String) -> *mut c_char {
    // Strip interior NUL bytes so CString::new never fails on adversarial HTML
    let sanitized = if s.as_bytes().contains(&0) {
        s.replace('\0', "")
    } else {
        s
    };
    match CString::new(sanitized) {
        Ok(cs) => cs.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

unsafe fn slice_from_raw_parts_checked<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    if len == 0 {
        return Some("");
    }
    if ptr.is_null() {
        return None;
    }
    let bytes = std::slice::from_raw_parts(ptr, len);
    std::str::from_utf8(bytes).ok()
}

/// Zero-JSON fast FFI entrypoint for `bun:ffi`.
///
/// # Safety
/// - `html_ptr` must be valid for `html_len` bytes when `html_len > 0`.
/// - `url_ptr` must be valid for `url_len` bytes when `url_len > 0`.
/// - `selector_ptr` must be valid for `selector_len` bytes when `selector_len > 0`.
/// - `out_status` may be null or point to a writable `u8`.
/// - The returned `*mut c_char` (if non-null) MUST be freed with `free_rust_string`.
#[no_mangle]
pub unsafe extern "C" fn extract_markdown_ffi(
    html_ptr: *const u8,
    html_len: u32,
    url_ptr: *const u8,
    url_len: u32,
    selector_ptr: *const u8,
    selector_len: u32,
    link_format: u8,
    image_mode: u8,
    out_status: *mut u8,
) -> *mut c_char {
    let write_status = |code: u8| {
        if !out_status.is_null() {
            *out_status = code;
        }
    };

    let result = catch_unwind(AssertUnwindSafe(|| {
        let html = match slice_from_raw_parts_checked(html_ptr, html_len as usize) {
            Some(s) => s,
            None => return (FFI_STATUS_ERROR, String::from("invalid html utf-8 or null ptr")),
        };
        let url = match slice_from_raw_parts_checked(url_ptr, url_len as usize) {
            Some(s) => s,
            None => return (FFI_STATUS_DELEGATE, String::from("invalid url utf-8 or null ptr")),
        };
        let selector = match slice_from_raw_parts_checked(selector_ptr, selector_len as usize) {
            Some("") => None,
            Some(s) => Some(s.to_string()),
            None => {
                return (
                    FFI_STATUS_DELEGATE,
                    String::from("invalid selector utf-8 or null ptr"),
                )
            }
        };

        let opts = ExtractOptions {
            url: url.to_string(),
            css_selector: selector,
            link_format: LinkFormat::from_u8(link_format),
            image_mode: ImageMode::from_u8(image_mode),
        };

        match extract_markdown(html, &opts) {
            Ok(md) => (FFI_STATUS_OK, md),
            Err(ExtractError::DelegateToTs(reason)) => (FFI_STATUS_DELEGATE, reason),
            Err(ExtractError::InvalidInput(reason)) => (FFI_STATUS_ERROR, reason),
        }
    }));

    match result {
        Ok((status, payload)) => {
            write_status(status);
            if status == FFI_STATUS_OK {
                string_to_c_raw(payload)
            } else {
                std::ptr::null_mut()
            }
        }
        Err(_) => {
            write_status(FFI_STATUS_DELEGATE);
            std::ptr::null_mut()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonExtractRequest {
    html: String,
    url: String,
    #[serde(default)]
    css_selector: Option<String>,
    #[serde(default)]
    link_format: LinkFormat,
    #[serde(default)]
    image_mode: ImageMode,
}

#[derive(Serialize)]
struct JsonExtractResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    markdown: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegate: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// JSON C-ABI convenience entrypoint. Returned string must be freed with `free_rust_string`.
///
/// # Safety
/// - `input_json` must be a valid NUL-terminated UTF-8 C string or null.
#[no_mangle]
pub unsafe extern "C" fn extract_markdown_json_ffi(input_json: *const c_char) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if input_json.is_null() {
            return JsonExtractResponse {
                ok: false,
                markdown: None,
                delegate: Some(true),
                error: Some("null input".into()),
            };
        }
        let raw = match CStr::from_ptr(input_json).to_str() {
            Ok(s) => s,
            Err(_) => {
                return JsonExtractResponse {
                    ok: false,
                    markdown: None,
                    delegate: Some(true),
                    error: Some("invalid utf-8".into()),
                }
            }
        };
        let req: JsonExtractRequest = match serde_json::from_str(raw) {
            Ok(r) => r,
            Err(e) => {
                return JsonExtractResponse {
                    ok: false,
                    markdown: None,
                    delegate: Some(true),
                    error: Some(format!("json parse error: {}", e)),
                }
            }
        };
        let opts = ExtractOptions {
            url: req.url,
            css_selector: req.css_selector,
            link_format: req.link_format,
            image_mode: req.image_mode,
        };
        match extract_markdown(&req.html, &opts) {
            Ok(md) => JsonExtractResponse {
                ok: true,
                markdown: Some(md),
                delegate: None,
                error: None,
            },
            Err(ExtractError::DelegateToTs(reason)) => JsonExtractResponse {
                ok: false,
                markdown: None,
                delegate: Some(true),
                error: Some(reason),
            },
            Err(ExtractError::InvalidInput(reason)) => JsonExtractResponse {
                ok: false,
                markdown: None,
                delegate: None,
                error: Some(reason),
            },
        }
    }));

    let resp = result.unwrap_or_else(|_| JsonExtractResponse {
        ok: false,
        markdown: None,
        delegate: Some(true),
        error: Some("rust panic caught at ffi boundary".into()),
    });

    let json = serde_json::to_string(&resp).unwrap_or_else(|_| r#"{"ok":false,"delegate":true}"#.into());
    string_to_c_raw(json)
}

/// Free a string previously returned by `extract_markdown_ffi` or `extract_markdown_json_ffi`.
///
/// # Safety
/// - `ptr` must be null or a pointer previously returned by this library and not yet freed.
#[no_mangle]
pub unsafe extern "C" fn free_rust_string(ptr: *mut c_char) {
    if ptr.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        drop(CString::from_raw(ptr));
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(url: &str) -> ExtractOptions {
        ExtractOptions {
            url: url.to_string(),
            css_selector: None,
            link_format: LinkFormat::Inline,
            image_mode: ImageMode::Ignore,
        }
    }

    #[test]
    fn prunes_unwanted_elements() {
        let html = r#"
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <title>Test Page Title</title>
          <style>body { background: red; }</style>
          <script>console.log("unwanted script");</script>
        </head>
        <body>
          <nav><a href="/home">Home</a><a href="/about">About</a></nav>
          <header><h1>Welcome to Test Article</h1></header>
          <main id="main-content">
            <article>
              <h2>Main Headline</h2>
              <p>This is the main body paragraph that contains important textual content for LLM parsing.</p>
              <p>Another informative paragraph with key data points.</p>
            </article>
          </main>
          <aside>
            <svg><path d="M0 0h10v10H0z"/></svg>
            <form action="/subscribe"><input type="email" /><button>Submit</button></form>
          </aside>
          <footer><p>&copy; 2026 Example Corp. All rights reserved.</p></footer>
        </body>
        </html>"#;

        let md = extract_markdown(html, &opts("https://example.com/test")).unwrap();
        assert!(!md.contains("background: red"));
        assert!(!md.contains("unwanted script"));
        assert!(!md.contains("Home"));
        assert!(!md.contains("All rights reserved"));
        assert!(!md.contains("Submit"));
        assert!(md.contains("Main Headline\n\nThis is the main body paragraph"), "md={}", md);
        assert!(md.contains("important textual content"));
        assert!(!md.contains("\n\n\n"));
    }

    #[test]
    fn css_selector_scoping() {
        let html = r#"<html><body>
          <div class="sidebar"><p>Sidebar noise content</p></div>
          <div id="target-div"><p>Specific target article paragraph</p></div>
        </body></html>"#;
        let mut o = opts("https://example.com/target");
        o.css_selector = Some("#target-div".into());
        let md = extract_markdown(html, &o).unwrap();
        assert!(md.contains("Specific target article paragraph"));
        assert!(!md.contains("Sidebar noise content"));
    }

    #[test]
    fn converts_gfm_tables_and_survives_empty_tables() {
        let table_html = r#"<html><body><main>
          <h1>Pricing Table</h1>
          <table>
            <thead><tr><th>Plan</th><th>Monthly</th><th>Yearly</th></tr></thead>
            <tbody>
              <tr><td>Free</td><td>$0</td><td>$0</td></tr>
              <tr><td>Pro</td><td>$20</td><td>$200</td></tr>
            </tbody>
          </table>
        </main></body></html>"#;
        let md = extract_markdown(table_html, &opts("https://example.com/pricing")).unwrap();
        assert!(md.contains("| Plan | Monthly | Yearly |"), "md={}", md);
        assert!(md.contains("| Free | $0 | $0 |"), "md={}", md);
        assert!(md.contains("| Pro | $20 | $200 |"), "md={}", md);

        let empty_table = r#"<html><body><div id="m"><table></table><p>Back on track physio</p></div></body></html>"#;
        let mut o = opts("https://x.test/");
        o.css_selector = Some("#m".into());
        let md2 = extract_markdown(empty_table, &o).unwrap();
        assert!(md2.contains("Back on track physio"));

        let no_thead = r#"<html><body><div id="m"><table><tr><th>Day</th></tr><tr><td>Mon</td></tr></table></div></body></html>"#;
        let md3 = extract_markdown(no_thead, &o).unwrap();
        assert!(md3.contains("| Day |"), "md3={}", md3);
        assert!(md3.contains("| Mon |"), "md3={}", md3);
    }

    #[test]
    fn resolves_relative_and_base_hash_urls() {
        let body = "Enough body text to pass the useful-length floor. ".repeat(6);

        let rel_html = r#"<html><body><main>
          <h1>Documentation</h1>
          <p>Visit the <a href="/docs/getting-started">Getting Started</a> guide.</p>
          <p>Check the <a href="../api">API Reference</a>.</p>
        </main></body></html>"#;
        let md = extract_markdown(rel_html, &opts("https://example.com/v1/intro")).unwrap();
        assert!(md.contains("[Getting Started](https://example.com/docs/getting-started)"));
        assert!(md.contains("[API Reference](https://example.com/api)"));

        let plain = extract_markdown(
            &format!(r##"<html><head></head><body><article><p>{} <a href="#s">jump</a> <a href="rel">page</a></p></article></body></html>"##, body),
            &opts("https://x.test/start"),
        )
        .unwrap();
        assert!(plain.contains("[jump](#s)"), "plain={}", plain);
        assert!(plain.contains("[page](https://x.test/rel)"), "plain={}", plain);

        let based = extract_markdown(
            &format!(r##"<html><head><base href="/docs/"></head><body><article><p>{} <a href="#s">jump</a> <a href="rel">page</a></p></article></body></html>"##, body),
            &opts("https://x.test/start"),
        )
        .unwrap();
        assert!(based.contains("[jump](https://x.test/docs/#s)"), "based={}", based);
        assert!(based.contains("[page](https://x.test/rel)"), "based={}", based);

        let pruned_base = extract_markdown(
            &format!(r##"<html><head></head><body><nav><base href="/docs/"></nav><article><p>{} <a href="#top">top</a></p></article></body></html>"##, body),
            &opts("https://x.test/start"),
        )
        .unwrap();
        assert!(pruned_base.contains("[top](#top)"), "pruned_base={}", pruned_base);
    }

    #[test]
    fn light_dom_edge_cases() {
        let body = "Enough body text to pass the useful-length floor. ".repeat(6);

        // No <html>/<body>
        let md1 = extract_markdown(
            &format!(r#"<style>p{{}}</style><meta name=x content=y><ul><li><a href=/a>First post</a></li></ul><p>{}</p>"#, body),
            &opts("https://x.test/"),
        )
        .unwrap();
        assert!(md1.contains("Enough body text"));

        // <template> stays out
        let md2 = extract_markdown(
            &format!(r#"<html><body><article><p>{}</p><template><p>Hidden template text</p></template></article></body></html>"#, body),
            &opts("https://x.test/"),
        )
        .unwrap();
        assert!(!md2.contains("Hidden template text"));

        // <article> inside <noscript> in <head> reaches body
        let md3 = extract_markdown(
            &format!(r#"<html><head><noscript><article><p>{}</p></article></noscript></head><body></body></html>"#, body),
            &opts("https://x.test/"),
        )
        .unwrap();
        assert!(md3.contains("Enough body text"), "md3={}", md3);
    }

    #[test]
    fn link_formats_and_image_modes() {
        let html = r#"<!DOCTYPE html><html><head><title>Looka</title></head><body><main>
          <h1>Next-Gen Features</h1>
          <p>Read the <a href="https://example.com/docs">documentation</a> or check our <a href="https://example.com/blog">blog</a>.</p>
          <img src="https://example.com/logo.png" alt="Company Logo" />
          <img src="https://example.com/decorative.jpg" />
        </main></body></html>"#;

        let mut o = opts("https://example.com");
        o.link_format = LinkFormat::References;
        o.image_mode = ImageMode::AltOnly;
        let md = extract_markdown(html, &o).unwrap();
        assert!(md.contains("documentation [1]"), "md={}", md);
        assert!(md.contains("blog [2]"), "md={}", md);
        assert!(md.contains("### Referências"), "md={}", md);
        assert!(md.contains("[1]: https://example.com/docs"), "md={}", md);
        assert!(md.contains("[2]: https://example.com/blog"), "md={}", md);
        assert!(md.contains("[Imagem: Company Logo]"), "md={}", md);
        assert!(!md.contains("decorative.jpg"), "md={}", md);

        o.link_format = LinkFormat::Strip;
        o.image_mode = ImageMode::Markdown;
        let md2 = extract_markdown(html, &o).unwrap();
        assert!(md2.contains("documentation"));
        assert!(!md2.contains("https://example.com/docs"));
        assert!(md2.contains("![Company Logo](https://example.com/logo.png)"), "md2={}", md2);
    }

    #[test]
    fn link_density_pruning_and_news_fallback() {
        let tag_cloud = r#"<html><body><main>
          <h1>Substantial Article</h1>
          <p>This is a high quality article that contains a large volume of actual content and reading material.</p>
          <div class="tag-cloud">
            <a href="/t1">Tag 1</a><a href="/t2">Tag 2</a><a href="/t3">Tag 3</a>
            <a href="/t4">Tag 4</a><a href="/t5">Tag 5</a><a href="/t6">Tag 6</a>
            <a href="/t7">Tag 7</a><a href="/t8">Tag 8</a><a href="/t9">Tag 9</a>
            <a href="/t10">Tag 10</a>
          </div>
        </main></body></html>"#;
        let md = extract_markdown(tag_cloud, &opts("https://example.com")).unwrap();
        assert!(md.contains("Substantial Article"));
        assert!(!md.contains("Tag 1"));
        assert!(!md.contains("Tag 10"));

        let cards: String = (0..12)
            .map(|i| format!(r#"<div><a href="/news/{i}"><h2>Headline number {i} about a developing story</h2></a></div>"#))
            .collect();
        let news_html = format!(r#"<html><body><div id="wrap">{}</div></body></html>"#, cards);
        let md_news = extract_markdown(&news_html, &opts("https://news.test/")).unwrap();
        assert!(md_news.contains("Headline number 3"), "md_news={}", md_news);
    }

    #[test]
    fn ffi_safety_and_roundtrip() {
        let html = "<html><body><main><h1>Hello</h1><p>World\0NullSafe</p></main></body></html>";
        let url = "https://example.com/";
        let mut status: u8 = 99;
        unsafe {
            let ptr = extract_markdown_ffi(
                html.as_ptr(),
                html.len() as u32,
                url.as_ptr(),
                url.len() as u32,
                std::ptr::null(),
                0,
                0,
                0,
                &mut status,
            );
            assert_eq!(status, FFI_STATUS_OK);
            assert!(!ptr.is_null());
            let out = CStr::from_ptr(ptr).to_str().unwrap().to_string();
            free_rust_string(ptr);
            assert!(out.contains("Hello"));
            assert!(out.contains("WorldNullSafe"));

            // Null safety check
            let ptr2 = extract_markdown_ffi(
                std::ptr::null(),
                10,
                url.as_ptr(),
                url.len() as u32,
                std::ptr::null(),
                0,
                0,
                0,
                &mut status,
            );
            assert_eq!(status, FFI_STATUS_ERROR);
            assert!(ptr2.is_null());
            free_rust_string(std::ptr::null_mut());
        }
    }
}
