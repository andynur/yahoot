use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    extract::{
        Query, State,
        ws::{
            CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade, close_code,
            rejection::WebSocketUpgradeRejection,
        },
    },
    http::{StatusCode, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc},
    time::{self, Instant},
};
use uuid::Uuid;

use crate::{
    AppState, game,
    http::ApiError,
    monitor::{self, MONITOR},
    protocol::{self, Event, Ranking},
};

const PAYLOAD_LIMIT: usize = 16 * 1024;
const BUFFER_LIMIT: usize = 1024 * 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

pub type Frame = Utf8Bytes;

pub fn encode(event: Event<'_>) -> Frame {
    serde_json::to_string(&event)
        .expect("serializable wire event")
        .into()
}

struct Pending {
    message: Frame,
    _budget: OwnedSemaphorePermit,
}

#[derive(Clone)]
pub struct Outbox {
    queue: mpsc::Sender<Pending>,
    budget: Arc<Semaphore>,
    overflow: Arc<Notify>,
}

impl Outbox {
    pub fn send(&self, event: Event<'_>) {
        self.enqueue(&encode(event));
    }

    fn enqueue(&self, message: &Frame) {
        // Include the frame header in the byte budget.
        let size = message.len().saturating_add(10);
        if size <= BUFFER_LIMIT
            && let Ok(budget) = self.budget.clone().try_acquire_many_owned(size as u32)
            && self
                .queue
                .try_send(Pending {
                    message: message.clone(),
                    _budget: budget,
                })
                .is_ok()
        {
            return;
        }
        self.overflow.notify_one();
    }
}

struct Peer {
    host: bool,
    player: Option<String>,
    outbox: Outbox,
}

#[derive(Default)]
struct Room {
    peers: HashMap<Uuid, Peer>,
    reactions: HashMap<String, i64>,
}

#[derive(Default)]
pub struct Hub {
    rooms: Mutex<HashMap<String, Room>>,
    pub deadlines_changed: Notify,
}

impl Hub {
    fn subscribe(&self, session: &str, socket: Uuid, host: bool, outbox: Outbox) {
        self.rooms
            .lock()
            .unwrap()
            .entry(session.to_owned())
            .or_default()
            .peers
            .insert(
                socket,
                Peer {
                    host,
                    player: None,
                    outbox,
                },
            );
    }

    fn unsubscribe(&self, session: &str, socket: Uuid) {
        let mut rooms = self.rooms.lock().unwrap();
        if let Some(room) = rooms.get_mut(session) {
            if let Some(Peer {
                player: Some(player),
                ..
            }) = room.peers.remove(&socket)
                && !room
                    .peers
                    .values()
                    .any(|peer| peer.player.as_ref() == Some(&player))
            {
                room.reactions.remove(&player);
            }
            if room.peers.is_empty() {
                rooms.remove(session);
            }
        }
    }

    pub fn bind_player(&self, session: &str, socket: Uuid, player: &str) {
        if let Some(peer) = self
            .rooms
            .lock()
            .unwrap()
            .get_mut(session)
            .and_then(|room| room.peers.get_mut(&socket))
        {
            peer.player = Some(player.to_owned());
        }
    }

    pub fn host_online(&self, session: &str) -> bool {
        self.rooms
            .lock()
            .unwrap()
            .get(session)
            .is_some_and(|room| room.peers.values().any(|peer| peer.host))
    }

    pub fn allow_reaction(&self, session: &str, player: &str, now: i64) -> bool {
        let mut rooms = self.rooms.lock().unwrap();
        let Some(room) = rooms.get_mut(session) else {
            return false;
        };
        let last = room.reactions.entry(player.to_owned()).or_default();
        if now - *last < 600 {
            return false;
        }
        *last = now;
        true
    }

    pub fn public(&self, session: &str, event: Event<'_>) {
        let frame = encode(event);
        if let Some(room) = self.rooms.lock().unwrap().get(session) {
            for peer in room.peers.values() {
                peer.outbox.enqueue(&frame);
            }
        }
    }

    pub fn hosts(&self, session: &str, event: Event<'_>) {
        let frame = encode(event);
        if let Some(room) = self.rooms.lock().unwrap().get(session) {
            for peer in room.peers.values().filter(|peer| peer.host) {
                peer.outbox.enqueue(&frame);
            }
        }
    }

    pub fn private_results(&self, session: &str, frames: &HashMap<String, Frame>) {
        if let Some(room) = self.rooms.lock().unwrap().get(session) {
            for peer in room.peers.values() {
                if let Some(frame) = peer.player.as_ref().and_then(|id| frames.get(id)) {
                    peer.outbox.enqueue(frame);
                }
            }
        }
    }

    pub fn standings(&self, session: &str, rows: &[Ranking], ended: bool) {
        let event = |rows: &[Ranking]| {
            encode(if ended {
                Event::GameEnded { leaderboard: rows }
            } else {
                Event::Leaderboard {
                    leaderboard: rows,
                    r#final: false,
                }
            })
        };
        let public_rows = rankings_for(rows, None);
        let public_frame = event(&public_rows);
        let private_frames: HashMap<_, _> = rows
            .iter()
            .take(10)
            .map(|row| {
                let rows = rankings_for(rows, Some(&row.player_id));
                (row.player_id.as_str(), event(&rows))
            })
            .collect();
        if let Some(room) = self.rooms.lock().unwrap().get(session) {
            for peer in room.peers.values() {
                let frame = peer.player.as_deref().and_then(|id| private_frames.get(id));
                peer.outbox.enqueue(frame.unwrap_or(&public_frame));
            }
        }
    }
}

pub fn public_player_id(id: &str) -> String {
    Sha256::digest(id)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn rankings_for(rows: &[Ranking], player: Option<&str>) -> Vec<Ranking> {
    // The browser uses its own player ID for rejoin and for highlighting its rank.
    // Keep that ID on its own socket and use stable public IDs for the other rows.
    rows.iter()
        .take(10)
        .cloned()
        .map(|mut row| {
            if Some(row.player_id.as_str()) != player {
                row.player_id = public_player_id(&row.player_id);
            }
            row
        })
        .collect()
}

#[derive(Deserialize)]
pub struct SocketQuery {
    pin: Option<String>,
    role: Option<String>,
    token: Option<String>,
}

pub async fn upgrade(
    State(state): State<AppState>,
    Query(query): Query<SocketQuery>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    let pin: String = query
        .pin
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_digit)
        .take(6)
        .collect();
    if pin.is_empty() {
        return Ok(socket_error(StatusCode::BAD_REQUEST, "missing pin"));
    }

    let mut teacher = None;
    if query.role.as_deref() == Some("host") {
        let Some(owner) = query
            .token
            .as_deref()
            .and_then(|token| state.auth.verify(token))
        else {
            return Ok(socket_error(StatusCode::UNAUTHORIZED, "unauthorized"));
        };
        let (lookup_pin, lookup_owner) = (pin.clone(), owner.clone());
        if !state
            .db
            .call(move |db| {
                active_session(db, &lookup_pin, Some(&lookup_owner))
                    .map(|session| session.is_some())
            })
            .await?
        {
            return Ok(socket_error(
                StatusCode::FORBIDDEN,
                "host does not own this active game",
            ));
        }
        teacher = Some(owner);
    }

    let Ok(upgrade) = upgrade else {
        return Ok(socket_error(
            StatusCode::UPGRADE_REQUIRED,
            "expected a websocket upgrade",
        ));
    };
    let task = state.sockets.token();
    Ok(upgrade
        .max_message_size(PAYLOAD_LIMIT)
        .max_frame_size(PAYLOAD_LIMIT)
        .max_write_buffer_size(BUFFER_LIMIT)
        .on_upgrade(move |socket| async move {
            serve(socket, state, pin, teacher).await;
            drop(task);
        }))
}

fn socket_error(status: StatusCode, message: &'static str) -> Response {
    (
        status,
        [(CONTENT_TYPE, "text/plain;charset=utf-8")],
        message,
    )
        .into_response()
}

fn active_session(
    db: &rusqlite::Connection,
    pin: &str,
    teacher: Option<&str>,
) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT s.id FROM game_sessions s JOIN live_games g ON g.pin = s.pin
         WHERE s.pin = ?1 AND s.status <> 'ended' AND (?2 IS NULL OR s.host_teacher_id = ?2)",
        params![pin, teacher],
        |row| row.get(0),
    )
    .optional()
}

async fn serve(mut socket: WebSocket, state: AppState, pin: String, teacher: Option<String>) {
    let (queue, mut outgoing) = mpsc::channel(256);
    let outbox = Outbox {
        queue,
        budget: Arc::new(Semaphore::new(BUFFER_LIMIT)),
        overflow: Arc::new(Notify::new()),
    };
    let id = Uuid::new_v4();
    let host = teacher.is_some();
    MONITOR.ws_open(host);
    let session = state
        .db
        .call({
            let (pin, hub, outbox) = (pin.clone(), state.hub.clone(), outbox.clone());
            move |db| {
                // Recheck the owner at subscription time. The game may have ended during upgrade.
                let session = active_session(db, &pin, teacher.as_deref())?;
                if let Some(session) = &session {
                    game::snapshot(db, &pin, None, &outbox)?;
                    if host {
                        game::touch(db, &pin)?;
                    }
                    hub.subscribe(session, id, host, outbox);
                } else {
                    outbox.send(Event::Error {
                        message: "game not found",
                    });
                }
                Ok(session)
            }
        })
        .await;
    let session = match session {
        Ok(session) => session,
        Err(error) => {
            monitor::error("socket_open_failed", "could not open socket", error);
            MONITOR.ws_close(host, close_code::ABNORMAL);
            return;
        }
    };

    let mut player = None;
    let idle = time::sleep(IDLE_TIMEOUT);
    tokio::pin!(idle);
    let mut ping = time::interval_at(Instant::now() + IDLE_TIMEOUT / 2, IDLE_TIMEOUT / 2);
    let code = loop {
        let message = tokio::select! {
            biased;
            _ = state.shutdown.cancelled() => {
                let _ = time::timeout(Duration::from_secs(1), socket.send(Message::Close(Some(CloseFrame {
                    code: close_code::AWAY,
                    reason: "server stopping".into(),
                })))).await;
                break close_code::AWAY;
            }
            _ = outbox.overflow.notified() => break close_code::ABNORMAL,
            _ = &mut idle => break close_code::ABNORMAL,
            pending = outgoing.recv() => {
                let Some(pending) = pending else { break close_code::ABNORMAL };
                let bytes = pending.message.len();
                if !send(&mut socket, Message::Text(pending.message)).await {
                    break close_code::ABNORMAL;
                }
                MONITOR.ws_send(bytes);
                continue;
            }
            _ = ping.tick() => {
                if !send(&mut socket, Message::Ping(Default::default())).await {
                    break close_code::ABNORMAL;
                }
                continue;
            }
            message = socket.recv() => message,
        };
        let received_at = game::now_ms();
        idle.as_mut().reset(Instant::now() + IDLE_TIMEOUT);
        let command = match message {
            Some(Ok(Message::Text(raw))) => protocol::parse(raw.as_bytes()),
            Some(Ok(Message::Binary(raw))) => protocol::parse(&raw),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(frame))) => {
                break frame.map_or(close_code::STATUS, |frame| frame.code);
            }
            _ => break close_code::ABNORMAL,
        };
        let Some(command) = command else {
            MONITOR.ws_invalid();
            outbox.send(Event::Error {
                message: "malformed or unknown message",
            });
            continue;
        };
        if let Some(session) = &session {
            let context = game::SocketCommand {
                pin: pin.clone(),
                session: session.clone(),
                socket: id,
                host,
                player: player.clone(),
                outbox: outbox.clone(),
                hub: state.hub.clone(),
                received_at,
            };
            match state.db.call(move |db| context.dispatch(db, command)).await {
                Ok(bound) => player = bound,
                Err(error) => {
                    monitor::error("socket_command_failed", "socket command failed", error);
                    outbox.send(Event::Error {
                        message: "internal error",
                    });
                }
            }
        } else {
            outbox.send(Event::Error {
                message: "game not found",
            });
        }
    };
    MONITOR.ws_close(host, code);

    if let Some(session) = session {
        if host {
            let hub = state.hub.clone();
            let closing_session = session.clone();
            if let Err(error) = state
                .db
                .call(move |db| {
                    let result = db.execute(
                        "UPDATE live_games SET updated_at = ?1
                     WHERE pin = ?2 AND json_extract(snapshot, '$.sessionId') = ?3",
                        params![game::now_ms(), pin, closing_session],
                    );
                    hub.unsubscribe(&closing_session, id);
                    result.map(|_| ())
                })
                .await
            {
                monitor::error("socket_close_failed", "socket cleanup failed", error);
                state.hub.unsubscribe(&session, id);
            }
        } else {
            state.hub.unsubscribe(&session, id);
        }
    }
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        time::timeout(IDLE_TIMEOUT / 2, socket.send(message)).await,
        Ok(Ok(()))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_slow_socket_cannot_enqueue_more_than_one_megabyte() {
        let (queue, mut outgoing) = mpsc::channel(256);
        let outbox = Outbox {
            queue,
            budget: Arc::new(Semaphore::new(BUFFER_LIMIT)),
            overflow: Arc::new(Notify::new()),
        };
        let frame = Frame::from("x".repeat(BUFFER_LIMIT / 2));
        outbox.enqueue(&frame);
        outbox.enqueue(&frame);
        time::timeout(Duration::from_secs(1), outbox.overflow.notified())
            .await
            .expect("queue overflow closes the socket");
        assert_eq!(outgoing.len(), 1);

        let pending = outgoing.try_recv().unwrap();
        assert!(outbox.budget.available_permits() < BUFFER_LIMIT / 2);
        drop(pending);
        assert_eq!(outbox.budget.available_permits(), BUFFER_LIMIT);
    }

    #[test]
    fn disconnect_releases_host_presence_and_the_empty_room() {
        let hub = Hub::default();
        let id = Uuid::new_v4();
        let (queue, _outgoing) = mpsc::channel(256);
        hub.subscribe(
            "session",
            id,
            true,
            Outbox {
                queue,
                budget: Arc::new(Semaphore::new(BUFFER_LIMIT)),
                overflow: Arc::new(Notify::new()),
            },
        );
        assert!(hub.host_online("session"));
        hub.unsubscribe("session", id);
        assert!(!hub.host_online("session"));
        assert!(hub.rooms.lock().unwrap().is_empty());
    }
}
