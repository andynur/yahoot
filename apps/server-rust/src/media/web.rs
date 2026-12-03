use std::{path::Path, sync::LazyLock};

use axum::{
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use regex::Regex;

use super::{IMMUTABLE, Media, resolve_file, serve_file};

static EXTENSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.([a-z0-9]+)$").unwrap());
static HASHED_ASSET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)-[a-z0-9_-]{8,}\.(js|css)$").unwrap());

pub async fn serve(State(media): State<Media>, request: Request) -> Response {
    let not_found = || {
        (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "text/plain;charset=utf-8")],
            "not found",
        )
            .into_response()
    };
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return not_found();
    }
    let Some(root) = media.web else {
        return not_found();
    };
    let Ok(decoded) = percent_decode_str(request.uri().path()).decode_utf8() else {
        return not_found();
    };
    let clean = decoded.replace('\\', "/");
    if clean.contains("..")
        || clean.contains('\0')
        || ["/api", "/uploads", "/ws"].iter().any(|prefix| {
            clean
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
    {
        return not_found();
    }

    let (file, content_type, cache) = match EXTENSION.captures(&clean) {
        Some(parts) => {
            let ext = parts[1].to_ascii_lowercase();
            if matches!(ext.as_str(), "br" | "gz") {
                return not_found();
            }
            let cache = if HASHED_ASSET.is_match(&clean) || clean.starts_with("/fonts/") {
                IMMUTABLE
            } else {
                "public, max-age=3600"
            };
            (clean.trim_start_matches('/'), content_type(&ext), cache)
        }
        None => ("index.html", content_type("html"), "no-cache"),
    };

    let accepts = request
        .headers()
        .get(header::ACCEPT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut picked = None;
    for (coding, suffix) in [("br", "br"), ("gzip", "gz")] {
        if accepts.contains(coding)
            && let Some(path) = resolve_file(&root, Path::new(&format!("{file}.{suffix}"))).await
        {
            picked = Some((path, Some(coding)));
            break;
        }
    }
    let (path, encoding) = match picked {
        Some(picked) => picked,
        None => match resolve_file(&root, Path::new(file)).await {
            Some(path) => (path, None),
            None => return not_found(),
        },
    };

    let mut response = match serve_file(path, request).await {
        Ok(response) if response.status() == StatusCode::NOT_FOUND => return not_found(),
        Ok(response) => response,
        Err(error) => {
            crate::monitor::error("serve_web_file", "could not serve web file", error);
            return (StatusCode::INTERNAL_SERVER_ERROR, "internal error").into_response();
        }
    };
    let headers = response.headers_mut();
    if let Some(content_type) = content_type {
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    }
    if let Some(encoding) = encoding {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    response
}

fn content_type(ext: &str) -> Option<&'static str> {
    match ext {
        "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "html" => Some("text/html; charset=utf-8"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "ico" => Some("image/x-icon"),
        "woff2" => Some("font/woff2"),
        "mp3" => Some("audio/mpeg"),
        "json" | "map" => Some("application/json"),
        "txt" => Some("text/plain; charset=utf-8"),
        _ => None,
    }
}
