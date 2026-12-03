use std::{
    collections::{BTreeMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{MatchedPath, Request},
    http::{Method, StatusCode},
    middleware::Next,
    response::Response,
};
use serde::Serialize;
use serde_json::{Value, json};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, get_current_pid};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const HTTP_WINDOW: Duration = Duration::from_secs(5 * 60);
const ERROR_WINDOW: Duration = Duration::from_secs(15 * 60);
const SAMPLE_LIMIT: usize = 65_536;
const ERROR_LIMIT: usize = 50;
const ROUTE_LIMIT: usize = 12;

pub static MONITOR: LazyLock<Monitor> = LazyLock::new(Monitor::new);

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpCounts {
    requests: u64,
    errors_4xx: u64,
    errors_5xx: u64,
}

impl HttpCounts {
    fn record(&mut self, status: StatusCode) {
        self.requests += 1;
        self.errors_4xx += u64::from(status.is_client_error());
        self.errors_5xx += u64::from(status.is_server_error());
    }
}

#[derive(Clone)]
struct HttpSample {
    at: Instant,
    route: String,
    status: StatusCode,
    ms: u64,
}

#[derive(Default)]
struct HttpMetrics {
    totals: HttpCounts,
    samples: VecDeque<HttpSample>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct SocketMetrics {
    active: u64,
    hosts: u64,
    players: u64,
    peak: u64,
    opened_since_start: u64,
    closed_since_start: u64,
    rejected_upgrades: u64,
    invalid_messages: u64,
    outbound_messages: u64,
    outbound_bytes: u64,
    #[serde(skip)]
    close_codes: BTreeMap<u16, u64>,
}

#[derive(Serialize)]
struct ErrorSample {
    #[serde(skip)]
    observed: Instant,
    at: String,
    source: &'static str,
    message: &'static str,
}

#[derive(Default)]
struct ErrorMetrics {
    total: u64,
    times: VecDeque<Instant>,
    recent: VecDeque<ErrorSample>,
}

pub struct Monitor {
    http: Mutex<HttpMetrics>,
    websocket: Mutex<SocketMetrics>,
    errors: Mutex<ErrorMetrics>,
    process: Mutex<Option<System>>,
    cpu_cores: usize,
}

impl Monitor {
    fn new() -> Self {
        let monitor = Self {
            http: Mutex::default(),
            websocket: Mutex::default(),
            errors: Mutex::default(),
            process: Mutex::new(System::new().ok()),
            cpu_cores: std::thread::available_parallelism().map_or(1, usize::from),
        };
        monitor.process_snapshot(Instant::now());
        monitor
    }

    fn record_http(&self, route: String, status: StatusCode, elapsed: Duration) {
        let mut http = self.http.lock().unwrap();
        http.totals.record(status);
        http.samples.push_back(HttpSample {
            at: Instant::now(),
            route,
            status,
            ms: millis(elapsed),
        });
        trim(&mut http.samples, HTTP_WINDOW, SAMPLE_LIMIT, |sample| {
            sample.at
        });
    }

    pub fn ws_open(&self, host: bool) {
        let mut ws = self.websocket.lock().unwrap();
        ws.active += 1;
        ws.hosts += u64::from(host);
        ws.players += u64::from(!host);
        ws.opened_since_start += 1;
        ws.peak = ws.peak.max(ws.active);
    }

    pub fn ws_close(&self, host: bool, code: u16) {
        let mut ws = self.websocket.lock().unwrap();
        ws.active -= 1;
        ws.hosts -= u64::from(host);
        ws.players -= u64::from(!host);
        ws.closed_since_start += 1;
        *ws.close_codes.entry(code).or_default() += 1;
    }

    pub fn ws_reject(&self) {
        self.websocket.lock().unwrap().rejected_upgrades += 1;
    }

    pub fn ws_invalid(&self) {
        self.websocket.lock().unwrap().invalid_messages += 1;
    }

    pub fn ws_send(&self, bytes: usize) {
        let mut ws = self.websocket.lock().unwrap();
        ws.outbound_messages += 1;
        ws.outbound_bytes += bytes as u64;
    }

    fn record_error(&self, source: &'static str, message: &'static str) {
        let mut errors = self.errors.lock().unwrap();
        let observed = Instant::now();
        errors.total += 1;
        errors.times.push_back(observed);
        errors.recent.push_back(ErrorSample {
            observed,
            at: timestamp(),
            source,
            message,
        });
        trim(&mut errors.times, HTTP_WINDOW, SAMPLE_LIMIT, |at| *at);
        trim(&mut errors.recent, ERROR_WINDOW, ERROR_LIMIT, |sample| {
            sample.observed
        });
    }

    pub fn snapshot(&self, started: Instant) -> Value {
        let process = self.process_snapshot(started);
        let http = {
            let mut http = self.http.lock().unwrap();
            trim(&mut http.samples, HTTP_WINDOW, SAMPLE_LIMIT, |sample| {
                sample.at
            });
            (http.totals, http.samples.clone())
        };
        let websocket = {
            let ws = self.websocket.lock().unwrap();
            let mut close_codes: Vec<_> = ws.close_codes.iter().collect();
            close_codes.sort_by_key(|(code, count)| (std::cmp::Reverse(**count), **code));
            let mut snapshot = json!(*ws);
            snapshot["closeCodes"] = json!(
                close_codes
                    .into_iter()
                    .map(|(code, count)| json!({ "code": code, "count": count }))
                    .collect::<Vec<_>>()
            );
            snapshot
        };
        let errors = {
            let mut errors = self.errors.lock().unwrap();
            trim(&mut errors.times, HTTP_WINDOW, SAMPLE_LIMIT, |at| *at);
            trim(&mut errors.recent, ERROR_WINDOW, ERROR_LIMIT, |sample| {
                sample.observed
            });
            json!({
                "sinceStart": errors.total,
                "lastFiveMinutes": errors.times.len(),
                "recent": errors.recent.iter().rev().collect::<Vec<_>>()
            })
        };
        json!({
            "generatedAt": timestamp(),
            "process": process,
            "http": http_snapshot(http.0, &http.1),
            "websocket": websocket,
            "errors": errors,
        })
    }

    fn process_snapshot(&self, started: Instant) -> Value {
        let mut system = self.process.lock().unwrap();
        let (rss, cpu) = get_current_pid()
            .ok()
            .and_then(|pid| {
                let system = system.as_mut()?;
                system.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&[pid]),
                    false,
                    ProcessRefreshKind::nothing().with_cpu().with_memory(),
                );
                system
                    .process(pid)
                    .map(|process| (process.memory(), process.cpu_usage()))
            })
            .unwrap_or_default();
        json!({
            "uptimeSeconds": started.elapsed().as_secs_f64().round() as u64,
            "rssBytes": rss,
            "heapUsedBytes": 0,
            "heapTotalBytes": 0,
            "externalBytes": 0,
            "cpuPercent": (f64::from(cpu) * 10.0 / self.cpu_cores as f64).round() / 10.0,
            "cpuCores": self.cpu_cores,
        })
    }
}

fn http_snapshot(totals: HttpCounts, samples: &VecDeque<HttpSample>) -> Value {
    let mut counts = HttpCounts::default();
    let mut routes = BTreeMap::<_, (u64, u64, u64)>::new();
    let mut durations = Vec::with_capacity(samples.len());
    for sample in samples {
        counts.record(sample.status);
        durations.push(sample.ms);
        let (requests, errors, total) = routes.entry(sample.route.as_str()).or_default();
        *requests += 1;
        *errors += u64::from(sample.status.as_u16() >= 400);
        *total += sample.ms;
    }
    durations.sort_unstable();
    let p95 = durations
        .get((durations.len() * 95).div_ceil(100).saturating_sub(1))
        .copied()
        .unwrap_or(0);
    let mut window = json!(counts);
    window["averageMs"] = json!(average(durations.iter().sum(), counts.requests));
    window["p95Ms"] = json!(p95);
    let mut routes: Vec<_> = routes.into_iter().collect();
    routes.sort_by_key(|(route, (requests, _, _))| (std::cmp::Reverse(*requests), *route));
    json!({
        "sinceStart": totals,
        "lastFiveMinutes": window,
        "routes": routes.into_iter().take(ROUTE_LIMIT).map(|(route, (requests, errors, total))| {
            json!({ "route": route, "requests": requests, "errors": errors, "averageMs": average(total, requests) })
        }).collect::<Vec<_>>(),
    })
}

fn average(total: u64, count: u64) -> u64 {
    (total + count / 2).checked_div(count).unwrap_or(0)
}

fn trim<T>(
    samples: &mut VecDeque<T>,
    window: Duration,
    limit: usize,
    observed: impl Fn(&T) -> Instant,
) {
    while samples.len() > limit
        || samples
            .front()
            .is_some_and(|sample| observed(sample).elapsed() > window)
    {
        samples.pop_front();
    }
}

fn millis(duration: Duration) -> u64 {
    (duration.as_secs_f64() * 1000.0).round() as u64
}

fn timestamp() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("UTC timestamp")
}

pub fn error(event: &'static str, message: &'static str, error: impl std::fmt::Display) {
    MONITOR.record_error(event, message);
    tracing::error!(event, error = %error);
}

pub async fn observe_http(request: Request, next: Next) -> Response {
    let started = Instant::now();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|path| path.as_str());
    let websocket = route == Some("/ws");
    let api = route.filter(|path| path.starts_with("/api/") || *path == "/uploads/{file}");
    let route = api
        .filter(|_| request.method() != Method::OPTIONS)
        .map(|route| {
            match route {
                "/api/quizzes/{id}" => "/api/quizzes/:id",
                "/api/games/{pin}" | "/api/games/{pin}/results" | "/api/games/{pin}/share" => {
                    "/api/games/:pin"
                }
                "/api/sessions/{id}/report" => "/api/sessions/:id/report",
                "/api/public/results/{token}" => "/api/public/results/:token",
                // Use the matched route to keep filenames and other user input out of metrics.
                route => route,
            }
            .to_owned()
        });
    let response = next.run(request).await;
    if websocket && response.status() != StatusCode::SWITCHING_PROTOCOLS {
        MONITOR.ws_reject();
    }
    if let Some(route) = route
        && response.status() != StatusCode::METHOD_NOT_ALLOWED
    {
        MONITOR.record_http(route, response.status(), started.elapsed());
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_expires_and_totals_survive_the_window() {
        let monitor = Monitor::new();
        monitor.record_http(
            "/api/health".into(),
            StatusCode::OK,
            Duration::from_millis(3),
        );
        monitor.record_http(
            "/api/health".into(),
            StatusCode::SERVICE_UNAVAILABLE,
            Duration::from_millis(7),
        );
        monitor.http.lock().unwrap().samples[0].at =
            Instant::now() - HTTP_WINDOW - Duration::from_secs(1);

        monitor.record_error("expired", "expired error");
        let expired = Instant::now() - ERROR_WINDOW - Duration::from_secs(1);
        {
            let mut errors = monitor.errors.lock().unwrap();
            errors.times[0] = expired;
            errors.recent[0].observed = expired;
        }
        for _ in 0..ERROR_LIMIT + 1 {
            monitor.record_error("fixture", "safe message");
        }

        let snapshot = monitor.snapshot(Instant::now());
        assert_eq!(
            snapshot["http"]["sinceStart"],
            json!({"requests": 2, "errors4xx": 0, "errors5xx": 1})
        );
        assert_eq!(
            snapshot["http"]["lastFiveMinutes"],
            json!({
                "requests": 1, "errors4xx": 0, "errors5xx": 1, "averageMs": 7, "p95Ms": 7,
            })
        );
        let errors = &snapshot["errors"];
        assert_eq!(errors["sinceStart"], ERROR_LIMIT + 2);
        assert_eq!(errors["lastFiveMinutes"], ERROR_LIMIT + 1);
        let samples = errors["recent"].as_array().unwrap();
        assert_eq!(samples.len(), ERROR_LIMIT);
        assert!(
            samples
                .iter()
                .all(|entry| entry["source"] == "fixture" && entry["message"] == "safe message")
        );
    }
}
