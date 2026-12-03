use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const AVATARS: &[&str] = &["🦊", "🐼", "🐯", "🦁", "🐸", "🐵", "🐨", "🦉", "🐢", "🦄"];
const REACTIONS: &[&str] = &["😂", "😮", "😎", "🔥", "❤️", "👏"];

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    PlayerJoin {
        #[serde(rename = "pin")]
        _pin: String,
        #[serde(default, deserialize_with = "optional_string")]
        nickname: Option<String>,
        #[serde(default, deserialize_with = "optional_string")]
        avatar: Option<String>,
    },
    PlayerRejoin {
        #[serde(rename = "pin")]
        _pin: String,
        player_id: String,
    },
    PlayerAnswer {
        question_id: String,
        choice_index: usize,
    },
    PlayerReact {
        emoji: String,
    },
    HostStartQuestion {
        #[serde(rename = "pin")]
        _pin: String,
    },
    HostNext {
        #[serde(rename = "pin")]
        _pin: String,
    },
}

fn optional_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

pub fn parse(raw: &[u8]) -> Option<Command> {
    let mut value: Value = serde_json::from_slice(raw).ok()?;
    // JSON numbers such as 1.0 are integers in the JavaScript wire schema.
    if let Some(index) = value.get_mut("choiceIndex")
        && let Some(number) = index.as_f64()
        && number.fract() == 0.0
        && (0.0..=9_007_199_254_740_991.0).contains(&number)
    {
        *index = Value::from(number as u64);
    }
    let mut command: Command = serde_json::from_value(value).ok()?;
    match &mut command {
        Command::PlayerJoin {
            nickname, avatar, ..
        } => {
            if let Some(name) = nickname {
                *name = name
                    .trim_matches(|ch: char| {
                        ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{0085}')
                    })
                    .to_owned();
                if name.encode_utf16().count() > 20 {
                    return None;
                }
            }
            if avatar
                .as_deref()
                .is_some_and(|avatar| !AVATARS.contains(&avatar))
            {
                return None;
            }
        }
        Command::PlayerReact { emoji } if !REACTIONS.contains(&emoji.as_str()) => return None,
        Command::PlayerAnswer { choice_index, .. } if *choice_index > 9_007_199_254_740_991 => {
            return None;
        }
        _ => {}
    }
    Some(command)
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Phase {
    Lobby,
    QuestionActive,
    AnswersLocked,
    Reveal,
    Leaderboard,
    Ended,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionView<'a> {
    pub id: &'a str,
    pub index: usize,
    pub total: usize,
    pub kind: &'a str,
    pub prompt: &'a str,
    pub media: &'a Value,
    pub choices: &'a [String],
    pub starts_at: i64,
    pub deadline: i64,
    pub max_points: i64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ranking {
    pub player_id: String,
    pub nickname: String,
    pub avatar: String,
    pub score: i64,
    pub rank: i64,
    pub previous_rank: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Player<'a> {
    pub player_id: &'a str,
    pub nickname: &'a str,
    pub avatar: &'a str,
    pub score: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reveal<'a> {
    pub question_id: &'a str,
    pub correct_index: usize,
    pub tally: Vec<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Rejection {
    Closed,
    NotOpenYet,
    AlreadyAnswered,
    WrongQuestion,
    NotAPlayer,
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub enum Event<'a> {
    StateSnapshot {
        state: Phase,
        pin: &'a str,
        theme: &'a Value,
        you: Option<Player<'a>>,
        question: Option<QuestionView<'a>>,
        reveal: Option<Reveal<'a>>,
        answered: bool,
        leaderboard: &'a [Ranking],
        player_count: i64,
    },
    PlayerJoined {
        player_id: &'a str,
        nickname: &'a str,
        avatar: &'a str,
        player_count: i64,
    },
    QuestionShown {
        question: QuestionView<'a>,
    },
    AnswerCount {
        question_id: &'a str,
        count: i64,
    },
    Reaction {
        emoji: &'a str,
        from: &'a str,
    },
    AnswerAccepted {
        question_id: &'a str,
    },
    AnswerRejected {
        question_id: &'a str,
        reason: Rejection,
    },
    AnswerResult {
        question_id: &'a str,
        correct: bool,
        points_awarded: i64,
        total_score: i64,
    },
    QuestionClosed {
        #[serde(flatten)]
        reveal: Reveal<'a>,
    },
    Leaderboard {
        leaderboard: &'a [Ranking],
        r#final: bool,
    },
    GameEnded {
        leaderboard: &'a [Ranking],
    },
    Error {
        message: &'a str,
    },
}
