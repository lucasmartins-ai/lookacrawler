use std::io::{self, Read};

use lookacrawler_extractor::{extract_markdown, ExtractOptions, ImageMode, LinkFormat};

fn main() {
    let mut url = String::from("https://example.com/");
    let mut css_selector: Option<String> = None;
    let mut link_format = LinkFormat::Inline;
    let mut image_mode = ImageMode::Ignore;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--url" | "-u" => {
                if let Some(v) = args.next() {
                    url = v;
                }
            }
            "--selector" | "-s" => {
                css_selector = args.next();
            }
            "--link-format" => {
                if let Some(v) = args.next() {
                    link_format = match v.as_str() {
                        "references" => LinkFormat::References,
                        "strip" => LinkFormat::Strip,
                        _ => LinkFormat::Inline,
                    };
                }
            }
            "--image-mode" => {
                if let Some(v) = args.next() {
                    image_mode = match v.as_str() {
                        "alt_only" => ImageMode::AltOnly,
                        "markdown" => ImageMode::Markdown,
                        _ => ImageMode::Ignore,
                    };
                }
            }
            "--help" | "-h" => {
                eprintln!(
                    "Usage: lookacrawler-extract [--url URL] [--selector CSS] [--link-format inline|references|strip] [--image-mode ignore|alt_only|markdown] < input.html"
                );
                return;
            }
            _ => {}
        }
    }

    let mut html = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut html) {
        eprintln!("failed to read stdin: {}", e);
        std::process::exit(1);
    }

    let opts = ExtractOptions {
        url,
        css_selector,
        link_format,
        image_mode,
    };

    match extract_markdown(&html, &opts) {
        Ok(md) => print!("{}", md),
        Err(e) => {
            eprintln!("extraction failed: {}", e);
            std::process::exit(1);
        }
    }
}
