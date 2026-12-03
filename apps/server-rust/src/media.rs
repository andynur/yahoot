mod images;
mod web;

use std::{
    env,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Multipart, Path as RoutePath, Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware,
    response::Response,
    routing::{get, post},
};
use serde_json::{Value, json};
use tokio::{fs, sync::Semaphore, task};
use tower_http::services::ServeFile;
use uuid::Uuid;

use crate::{
    auth::TeacherAuth,
    http::{ApiError, Cors, apply_cors, preflight},
};

const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
static UPLOAD_SLOTS: Semaphore = Semaphore::const_new(4);
// Keep full-resolution decoding off the async runtime and run one decode at a time.
static DECODER: Semaphore = Semaphore::const_new(1);

#[derive(Clone)]
struct Media {
    auth: Arc<TeacherAuth>,
    uploads: PathBuf,
    web: Option<PathBuf>,
}

pub async fn mount(app: Router, auth: Arc<TeacherAuth>, cors: Cors) -> Result<Router> {
    let uploads = env_path("UPLOAD_DIR", "apps/server/uploads");
    fs::create_dir_all(&uploads)
        .await
        .context("create upload directory")?;
    let uploads = fs::canonicalize(uploads)
        .await
        .context("resolve upload directory")?;

    let web = env_path("WEB_DIST", "apps/web/dist");
    let web = match fs::canonicalize(&web).await {
        Ok(root) if resolve_file(&root, Path::new("index.html")).await.is_some() => Some(root),
        _ => {
            tracing::warn!(event = "web_build_missing", path = %web.display());
            None
        }
    };
    let media = Media { auth, uploads, web };
    let routes = Router::new()
        .route("/api/uploads", post(upload).options(preflight))
        .route("/uploads/{file}", get(download).options(preflight))
        .route_layer(middleware::from_fn_with_state(cors, apply_cors))
        .layer(DefaultBodyLimit::max(MAX_FILE_BYTES + 1024 * 1024))
        .fallback(web::serve)
        .with_state(media);
    Ok(app.merge(routes))
}

fn env_path(key: &str, default: &str) -> PathBuf {
    env::var_os(key).map_or_else(|| PathBuf::from(default), PathBuf::from)
}

async fn upload(
    State(media): State<Media>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    media.auth.require_teacher(request.headers())?;
    let slot = UPLOAD_SLOTS.acquire().await.map_err(ApiError::internal)?;
    let input = read_upload(request).await?;
    let permit = DECODER.acquire().await.map_err(ApiError::internal)?;
    let saved = task::spawn_blocking(move || {
        let _slot = slot;
        let (bytes, extension) = images::process(input)?;
        drop(permit);
        store(&media.uploads, bytes, extension).map_err(ApiError::internal)
    })
    .await
    .map_err(ApiError::internal)??;
    Ok((StatusCode::CREATED, Json(saved)))
}

fn store(root: &Path, bytes: Vec<u8>, extension: &str) -> std::io::Result<Value> {
    let id = Uuid::new_v4();
    let name = format!("{id}.{extension}");
    let temporary = root.join(format!(".{id}.tmp"));
    let result = std::fs::write(&temporary, &bytes)
        .and_then(|()| std::fs::rename(&temporary, root.join(&name)));
    if let Err(error) = result {
        let _ = std::fs::remove_file(temporary);
        return Err(error);
    }
    Ok(json!({ "url": format!("/uploads/{name}"), "bytes": bytes.len() }))
}

async fn read_upload(request: Request) -> Result<Vec<u8>, ApiError> {
    let no_file = || ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "no file field");
    let form_error = || ApiError::new(StatusCode::BAD_REQUEST, "expected a multipart form");
    let too_large = || ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "image must be under 10 MB");
    let multipart_error = |error: axum::extract::multipart::MultipartError| {
        if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
            too_large()
        } else {
            form_error()
        }
    };
    let is_urlencoded = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| {
            value
                .trim()
                .eq_ignore_ascii_case("application/x-www-form-urlencoded")
        });
    if is_urlencoded {
        return Err(no_file());
    }

    let mut multipart = Multipart::from_request(request, &())
        .await
        .map_err(|_| form_error())?;
    let mut first_file_field = None;
    let mut saw_file_field = false;
    while let Some(mut part) = multipart.next_field().await.map_err(multipart_error)? {
        if saw_file_field || part.name() != Some("file") {
            continue;
        }
        saw_file_field = true;
        if part.file_name().is_none() {
            continue;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = part.chunk().await.map_err(multipart_error)? {
            if bytes.len() + chunk.len() > MAX_FILE_BYTES {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        first_file_field = Some(bytes);
    }
    let bytes = first_file_field.ok_or_else(no_file)?;
    if bytes.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "file is empty",
        ));
    }
    Ok(bytes)
}

async fn download(
    State(media): State<Media>,
    RoutePath(raw_name): RoutePath<String>,
    request: Request,
) -> Result<Response, ApiError> {
    let not_found = || ApiError::new(StatusCode::NOT_FOUND, "not found");
    let name: String = raw_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if name.is_empty() || name.starts_with('.') {
        return Err(not_found());
    }
    let content_type =
        images::content_type(name.rsplit('.').next().unwrap_or_default()).ok_or_else(not_found)?;
    let path = resolve_file(&media.uploads, Path::new(&name))
        .await
        .ok_or_else(not_found)?;
    let mut response = serve_file(path, request)
        .await
        .map_err(ApiError::internal)?;
    if response.status() == StatusCode::NOT_FOUND {
        return Err(not_found());
    }
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(IMMUTABLE));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

async fn resolve_file(root: &Path, relative: &Path) -> Option<PathBuf> {
    let path = fs::canonicalize(root.join(relative)).await.ok()?;
    (path.starts_with(root) && fs::metadata(&path).await.ok()?.is_file()).then_some(path)
}

async fn serve_file(path: PathBuf, request: Request) -> std::io::Result<Response> {
    let (parts, _) = request.into_parts();
    let response = ServeFile::new(path)
        .try_call(Request::from_parts(parts, ()))
        .await?;
    Ok(response.map(Body::new))
}
