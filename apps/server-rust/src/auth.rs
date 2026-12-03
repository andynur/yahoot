use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use argon2::{Argon2, PasswordHasher, PasswordVerifier};
use axum::{
    Json,
    body::Bytes,
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode, header::AUTHORIZATION},
};
use jsonwebtoken::{
    Algorithm, DecodingKey, EncodingKey, Header, Validation, get_current_timestamp,
};
use regex::Regex;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::{
    AppState,
    http::{ApiError, parse_body, string_field, validation},
};

const TOKEN_LIFETIME_SECONDS: u64 = 7 * 24 * 60 * 60;
const FAILURE_WINDOW: Duration = Duration::from_secs(15 * 60);
const MAX_FAILURES: u8 = 10;
const MAX_TRACKED_ADDRESSES: usize = 10_000;

struct FailureBucket {
    since: Instant,
    failures: u8,
}

#[derive(Default)]
pub struct LoginAttempts(Mutex<HashMap<IpAddr, FailureBucket>>);

impl LoginAttempts {
    pub fn check(&self, ip: IpAddr) -> Result<(), ApiError> {
        let mut attempts = self.0.lock().unwrap();
        if let Some(bucket) = attempts.get(&ip) {
            let remaining = FAILURE_WINDOW.saturating_sub(bucket.since.elapsed());
            if remaining.is_zero() {
                attempts.remove(&ip);
            } else if bucket.failures >= MAX_FAILURES {
                return Err(ApiError::throttled(remaining.as_secs_f64().ceil() as u64));
            }
        }
        Ok(())
    }

    pub fn record_failure(&self, ip: IpAddr) {
        let mut attempts = self.0.lock().unwrap();
        if attempts.len() >= MAX_TRACKED_ADDRESSES {
            attempts.retain(|_, bucket| bucket.since.elapsed() < FAILURE_WINDOW);
            if attempts.len() >= MAX_TRACKED_ADDRESSES && !attempts.contains_key(&ip) {
                return;
            }
        }
        let bucket = attempts.entry(ip).or_insert(FailureBucket {
            since: Instant::now(),
            failures: 0,
        });
        if bucket.since.elapsed() >= FAILURE_WINDOW {
            *bucket = FailureBucket {
                since: Instant::now(),
                failures: 0,
            };
        }
        bucket.failures = bucket.failures.saturating_add(1);
    }

    pub fn record_success(&self, ip: IpAddr) {
        self.0.lock().unwrap().remove(&ip);
    }
}

pub struct TeacherAuth {
    signing_key: EncodingKey,
    verification_key: DecodingKey,
    validation: Validation,
    password_workers: Arc<Semaphore>,
    attempts: LoginAttempts,
}

#[derive(Serialize)]
struct NewToken {
    sub: String,
    iat: u64,
    exp: u64,
}

#[derive(Deserialize)]
struct VerifiedToken {
    sub: String,
    exp: u64,
}

impl TeacherAuth {
    pub fn new(secret: &[u8]) -> jsonwebtoken::errors::Result<Self> {
        let mut validation = Validation::new(Algorithm::HS256);
        validation.set_required_spec_claims(&["sub", "exp"]);
        validation.leeway = 0;
        validation.validate_nbf = true;
        validation.validate_aud = false;
        Ok(Self {
            signing_key: EncodingKey::from_secret(secret)?,
            verification_key: DecodingKey::from_secret(secret)?,
            validation,
            password_workers: Arc::new(Semaphore::new(2)),
            attempts: LoginAttempts::default(),
        })
    }

    fn sign(&self, teacher_id: String) -> Result<String, ApiError> {
        let iat = get_current_timestamp();
        let mut header = Header::new(Algorithm::HS256);
        header.typ = None;
        jsonwebtoken::encode(
            &header,
            &NewToken {
                sub: teacher_id,
                iat,
                exp: iat + TOKEN_LIFETIME_SECONDS,
            },
            &self.signing_key,
        )
        .map_err(ApiError::internal)
    }

    pub fn verify(&self, token: &str) -> Option<String> {
        let claims =
            jsonwebtoken::decode::<VerifiedToken>(token, &self.verification_key, &self.validation)
                .ok()?
                .claims;
        (!claims.sub.is_empty() && claims.exp > get_current_timestamp()).then_some(claims.sub)
    }

    pub fn require_teacher(&self, headers: &HeaderMap) -> Result<String, ApiError> {
        let teacher_id = headers
            .get(AUTHORIZATION)
            .and_then(|header| header.to_str().ok())
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .and_then(|(_, token)| self.verify(token));
        teacher_id.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "authentication required"))
    }

    fn password_permit(&self) -> Result<OwnedSemaphorePermit, ApiError> {
        self.password_workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "password verification is busy",
                )
            })
    }

    async fn hash_password(&self, password: String) -> Result<String, ApiError> {
        let permit = self.password_permit()?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            Argon2::default()
                .hash_password(password.as_bytes())
                .map(|hash| hash.to_string())
                .map_err(ApiError::internal)
        })
        .await
        .map_err(ApiError::internal)?
    }

    pub async fn verify_password(&self, password: String, hash: String) -> Result<bool, ApiError> {
        let permit = self.password_permit()?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let bytes = password.as_bytes();
            if hash.starts_with("$argon2") {
                Argon2::default()
                    .verify_password(bytes, hash.as_str())
                    .is_ok()
            } else if bytes.len() > 72 {
                // Bun prehashes long bcrypt passwords with the raw SHA-512 digest.
                bcrypt::verify(Sha512::digest(bytes), &hash).unwrap_or(false)
            } else {
                bcrypt::verify(bytes, &hash).unwrap_or(false)
            }
        })
        .await
        .map_err(ApiError::internal)
    }
}

pub async fn register(
    State(state): State<AppState>,
    bytes: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if !state.registration_enabled {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "registration is closed on this server",
        ));
    }
    let (email, password) = credentials(&parse_body(&bytes)?)?;
    let duplicate = || ApiError::new(StatusCode::CONFLICT, "email already registered");
    let lookup_email = email.clone();
    let exists = state
        .db
        .call(move |db| {
            db.query_row(
                "SELECT EXISTS (SELECT 1 FROM teachers WHERE email = ?1)",
                [lookup_email],
                |row| row.get::<_, bool>(0),
            )
        })
        .await?;
    if exists {
        return Err(duplicate());
    }

    let hash = state.auth.hash_password(password).await?;
    let id = Uuid::new_v4().to_string();
    let token = state.auth.sign(id.clone())?;
    let (insert_id, insert_email) = (id.clone(), email.clone());
    let inserted = state
        .db
        .call(move |db| {
            db.execute(
                "INSERT INTO teachers (id, email, password_hash, created_at)
             VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(email) DO NOTHING",
                params![insert_id, insert_email, hash],
            )
        })
        .await?;
    if inserted == 0 {
        return Err(duplicate());
    }
    Ok((
        StatusCode::CREATED,
        Json(json!({ "token": token, "teacher": { "id": id, "email": email } })),
    ))
}

pub async fn login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Value>, ApiError> {
    let ip = client_ip(peer.ip(), &headers);
    state.auth.attempts.check(ip)?;
    let (email, password) = credentials(&parse_body(&bytes)?)?;
    let lookup_email = email.clone();
    let teacher = state
        .db
        .call(move |db| {
            db.query_row(
                "SELECT id, password_hash FROM teachers WHERE email = ?1",
                [lookup_email],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
        })
        .await?;

    if let Some((id, hash)) = teacher
        && state.auth.verify_password(password, hash).await?
    {
        state.auth.attempts.record_success(ip);
        let token = state.auth.sign(id.clone())?;
        return Ok(Json(
            json!({ "token": token, "teacher": { "id": id, "email": email } }),
        ));
    }
    state.auth.attempts.record_failure(ip);
    Err(ApiError::new(
        StatusCode::UNAUTHORIZED,
        "invalid email or password",
    ))
}

pub fn client_ip(peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    // Caddy connects over loopback and appends the immediate client to this header.
    if peer.is_loopback()
        && let Some(ip) = headers
            .get("x-forwarded-for")
            .and_then(|header| header.to_str().ok())
            .and_then(|value| value.rsplit(',').next())
            .and_then(|value| value.trim().parse().ok())
    {
        return ip;
    }
    peer
}

fn credentials(body: &Value) -> Result<(String, String), ApiError> {
    static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^[A-Za-z0-9_'+.\-]*[A-Za-z0-9_+\-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$",
        )
        .expect("valid email pattern")
    });
    let mut issues = Vec::new();
    let email = string_field(body, "email").map_or_else(
        |error| {
            issues.push(error);
            ""
        },
        |email| email,
    );
    if body.get("email").is_some_and(Value::is_string) {
        if !EMAIL.is_match(email) || email.starts_with('.') || email.contains("..") {
            issues.push("Invalid email address".into());
        }
        if email.encode_utf16().count() > 254 {
            issues.push("Too big: expected string to have <=254 characters".into());
        }
    }
    let password = match string_field(body, "password") {
        Ok(password) => {
            match password.encode_utf16().count() {
                0..=7 => issues.push("Too small: expected string to have >=8 characters".into()),
                201.. => issues.push("Too big: expected string to have <=200 characters".into()),
                _ => {}
            }
            password
        }
        Err(error) => {
            issues.push(error);
            ""
        }
    };
    if !issues.is_empty() {
        return Err(validation(&issues));
    }
    Ok((email.into(), password.into()))
}
