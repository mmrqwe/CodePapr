/// Find a safe insertion point without serializing (and changing) the user's HTML.
/// Only walk the document prologue. Examples in comments, scripts, or body text
/// must never look like the actual opening head tag.
fn bootstrap_offset(html: &str) -> usize {
    let mut rest = html.trim_start_matches('\u{feff}');
    let mut offset = html.len() - rest.len();
    loop {
        rest = rest.trim_start();
        if let Some(comment) = rest.strip_prefix("<!--") {
            let Some((_, tail)) = comment.split_once("-->") else {
                break;
            };
            rest = tail;
            continue;
        }
        let Some(tag) = rest.strip_prefix('<') else {
            break;
        };
        let name = tag
            .split(|ch: char| ch.is_ascii_whitespace() || ch == '/' || ch == '>')
            .next()
            .unwrap_or_default();
        let head = name.eq_ignore_ascii_case("head");
        if !head && !name.eq_ignore_ascii_case("html") && !name.eq_ignore_ascii_case("!doctype") {
            break;
        }
        let mut quote = None;
        let end = tag.bytes().position(|ch| match quote {
            Some(q) => {
                if q == ch {
                    quote = None;
                }
                false
            }
            None if ch == b'"' || ch == b'\'' => {
                quote = Some(ch);
                false
            }
            None => ch == b'>',
        });
        let Some(end) = end else { break };
        rest = &tag[end + 1..];
        offset = html.len() - rest.len();
        if head {
            break;
        }
    }
    offset
}

fn loads_sdk(html: &str) -> bool {
    // Most pages use the implicit SDK. Parse only those that mention it.
    if !html.contains("__papr_sdk.js") {
        return false;
    }
    let doc = scraper::Html::parse_document(html);
    let selector = scraper::Selector::parse("script[src]").expect("static selector");
    doc.select(&selector).any(|script| {
        let url = script.value().attr("src").unwrap_or_default().trim();
        let path = url.split(['?', '#']).next().unwrap_or_default();
        path.rsplit('/').next() == Some("__papr_sdk.js")
            && ((!path.contains(':') && !path.starts_with("//"))
                || path.starts_with("codepapr-app://"))
    })
}

pub fn inject_sdk_into_html(html: &str, bootstrap: &str) -> String {
    let script = if loads_sdk(html) {
        ""
    } else {
        "\n<script src=\"/__papr_sdk.js\"></script>"
    };
    let (start, end) = html.split_at(bootstrap_offset(html));
    let mut output = String::with_capacity(html.len() + bootstrap.len() + script.len());
    output.push_str(start);
    output.push_str(bootstrap);
    output.push_str(script);
    output.push_str(end);
    output
}

pub fn get_sdk_js() -> &'static str {
    include_str!("../../resources/papr-sdk.js")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_script_after_head() {
        let html = "<html><head><title>Test</title></head><body></body></html>";
        let result = inject_sdk_into_html(html, "");
        assert!(result.contains("__papr_sdk.js"));
        assert!(result.contains("<script src=\"/__papr_sdk.js\"></script>"));
    }

    #[test]
    fn does_not_double_inject() {
        for src in ["/__papr_sdk.js", "./__papr_sdk.js", "../__papr_sdk.js?v=3"] {
            let html = format!(r#"<html><head><script src="{src}"></script></head></html>"#);
            assert_eq!(inject_sdk_into_html(&html, ""), html);
        }
    }

    #[test]
    fn handles_no_head_tag() {
        let html = "<html><body>No head</body></html>";
        let result = inject_sdk_into_html(html, "");
        assert!(result.contains("__papr_sdk.js"));
    }

    #[test]
    fn handles_no_head_no_html_tag() {
        let html = "<body>Bare body</body>";
        let result = inject_sdk_into_html(html, "");
        assert!(result.contains("__papr_sdk.js"));
        assert!(result.starts_with("\n<script"));
    }

    #[test]
    fn handles_uppercase_head() {
        let html = "<HTML><HEAD></HEAD><BODY></BODY></HTML>";
        let result = inject_sdk_into_html(html, "");
        assert!(result.contains("__papr_sdk.js"));
    }

    #[test]
    fn documentation_and_script_text_are_not_sdk_loaders() {
        let html = r#"<html><head><!-- __papr_sdk.js is automatically loaded --><script>const name = "__papr_sdk.js"</script></head></html>"#;
        let result = inject_sdk_into_html(html, "");
        assert!(result.contains(r#"<script src="/__papr_sdk.js"></script>"#));
    }

    #[test]
    fn skips_comments_and_quoted_gt_in_the_opening_tag() {
        let html = r#"<!-- example: <head> --><html><head data-label="3 > 2"></head></html>"#;
        let result = inject_sdk_into_html(html, "");
        assert!(result
            .starts_with("<!-- example: <head> --><html><head data-label=\"3 > 2\">\n<script"));
    }

    #[test]
    fn handles_case_changing_unicode_before_head() {
        // 'İ'（U+0130）小写化后字节数 2→3，Kelvin 符号（U+212A）3→1：
        // 旧实现用 lowercase 副本的偏移切分原文，这里会 panic 或注入错位。
        let html = "<!-- İ Kelvin: \u{212A} --><html><head></head><body></body></html>";
        let result = inject_sdk_into_html(html, "");
        assert!(result.contains("__papr_sdk.js"));
        assert!(result.starts_with("<!-- İ Kelvin: \u{212A} --><html><head>"));
    }

    #[test]
    fn sdk_js_is_nonempty() {
        let sdk = get_sdk_js();
        assert!(!sdk.is_empty());
        assert!(sdk.contains("window.papr"));
    }
}
