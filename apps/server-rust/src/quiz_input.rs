use serde_json::{Value, json};

use crate::http::{ApiError, json_type, validation};

pub struct QuizInput {
    pub title: String,
    pub seconds: i64,
    pub points: i64,
    pub theme: Value,
    pub questions: Vec<QuestionInput>,
}

pub struct QuestionInput {
    pub kind: &'static str,
    pub prompt: String,
    pub media: Value,
    pub choices: Vec<String>,
    pub correct_index: i64,
    pub seconds: i64,
    pub points: i64,
}

impl QuizInput {
    pub fn parse(body: &Value) -> Result<Self, ApiError> {
        let mut check = Check::default();
        let title = check.text(body.get("title"), 200);
        let seconds = check.integer(body.get("defaultTimeLimitSeconds"), 5, Some(120), Some(20));
        let points = check.integer(body.get("defaultMaxPoints"), 100, Some(5000), Some(1000));
        let theme = check.theme(body.get("theme"));
        let questions = check.items(body.get("questions")).map(|items| {
            let questions = items
                .iter()
                .filter_map(|item| check.question(item))
                .collect();
            check.length("array", "items", items.len(), 1, 50);
            questions
        });
        if !check.issues.is_empty() {
            return Err(validation(&check.issues));
        }
        Ok(Self {
            title: title.unwrap(),
            seconds: seconds.unwrap(),
            points: points.unwrap(),
            theme: theme.unwrap(),
            questions: questions.unwrap(),
        })
    }
}

#[derive(Default)]
struct Check {
    issues: Vec<String>,
}

impl Check {
    fn invalid_type(&mut self, expected: &str, input: Option<&Value>) {
        self.issues.push(format!(
            "Invalid input: expected {expected}, received {}",
            json_type(input)
        ));
    }

    fn length(&mut self, kind: &str, unit: &str, length: usize, min: usize, max: usize) {
        if length < min {
            self.issues
                .push(format!("Too small: expected {kind} to have >={min} {unit}"));
        } else if length > max {
            self.issues
                .push(format!("Too big: expected {kind} to have <={max} {unit}"));
        }
    }

    fn text(&mut self, input: Option<&Value>, max: usize) -> Option<String> {
        let Some(text) = input.and_then(Value::as_str) else {
            self.invalid_type("string", input);
            return None;
        };
        let text =
            text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
        self.length("string", "characters", text.encode_utf16().count(), 1, max);
        Some(text.into())
    }

    fn items<'a>(&mut self, input: Option<&'a Value>) -> Option<&'a [Value]> {
        let Some(items) = input.and_then(Value::as_array) else {
            self.invalid_type("array", input);
            return None;
        };
        Some(items)
    }

    fn integer(
        &mut self,
        input: Option<&Value>,
        min: i64,
        max: Option<i64>,
        default: Option<i64>,
    ) -> Option<i64> {
        if input.is_none() && default.is_some() {
            return default;
        }
        let Some(number) = input.and_then(Value::as_f64) else {
            self.invalid_type("number", input);
            return None;
        };
        const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
        if number.fract() != 0.0 {
            self.invalid_type("int", input);
            return None;
        }
        if number.abs() > MAX_SAFE_INTEGER {
            let message = if number.is_sign_negative() {
                "Too small: expected int to be >=-9007199254740991"
            } else {
                "Too big: expected int to be <=9007199254740991"
            };
            self.issues.push(message.into());
        }
        let number = number as i64;
        if number < min {
            self.issues
                .push(format!("Too small: expected number to be >={min}"));
        }
        if let Some(max) = max
            && number > max
        {
            self.issues
                .push(format!("Too big: expected number to be <={max}"));
        }
        Some(number)
    }

    fn option(&mut self, input: Option<&Value>, values: &[&'static str]) -> Option<&'static str> {
        if let Some(value) = values
            .iter()
            .copied()
            .find(|v| input.and_then(Value::as_str) == Some(*v))
        {
            return Some(value);
        }
        self.issues.push(format!(
            "Invalid option: expected one of {}",
            values
                .iter()
                .map(|value| format!("{value:?}"))
                .collect::<Vec<_>>()
                .join("|"),
        ));
        None
    }

    fn url(&mut self, input: Option<&Value>, video: bool) -> Option<String> {
        let url = self.text(input, 2000)?;
        if video {
            if !is_youtube_url(&url) {
                self.issues.push("paste a YouTube link".into());
            }
        } else if !url.starts_with("/uploads/")
            && !["http://", "https://"].iter().any(|prefix| {
                url.get(..prefix.len())
                    .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
            })
        {
            self.issues
                .push("media url must be http(s) or an /uploads/ path".into());
        }
        Some(url)
    }

    fn theme(&mut self, input: Option<&Value>) -> Option<Value> {
        let Some(theme) = input else {
            return Some(json!({ "preset": "purple" }));
        };
        if !theme.is_object() {
            self.invalid_type("object", input);
            return None;
        }
        let preset = match theme.get("preset") {
            None => Some("purple"),
            value => self.option(
                value,
                &["purple", "midnight", "sunset", "forest", "ocean", "candy"],
            ),
        };
        let image = theme
            .get("image")
            .and_then(|image| self.url(Some(image), false));
        let mut parsed = json!({ "preset": preset? });
        if let Some(image) = image {
            parsed["image"] = json!(image);
        }
        Some(parsed)
    }

    fn media(&mut self, input: Option<&Value>) -> Option<Value> {
        let Some(media) = input else {
            return Some(json!({ "kind": "none" }));
        };
        if !media.is_object() {
            self.invalid_type("object", input);
            return None;
        }
        match media.get("kind").and_then(Value::as_str) {
            Some("none") => Some(json!({ "kind": "none" })),
            Some(kind @ ("image" | "video")) => {
                let url = self.url(media.get("url"), kind == "video")?;
                Some(json!({ "kind": kind, "url": url }))
            }
            _ => {
                self.issues.push(
                    "Invalid discriminator value. Expected 'none' | 'image' | 'video'".into(),
                );
                None
            }
        }
    }

    fn question(&mut self, input: &Value) -> Option<QuestionInput> {
        if !input.is_object() {
            self.invalid_type("object", Some(input));
            return None;
        }
        let kind = match input.get("kind") {
            None => Some("multiple_choice"),
            value => self.option(value, &["multiple_choice", "true_false"]),
        };
        let prompt = self.text(input.get("prompt"), 500);
        let media = self.media(input.get("media"));
        let choices = self.items(input.get("choices")).and_then(|items| {
            let parsed: Vec<_> = items
                .iter()
                .map(|item| self.text(Some(item), 200))
                .collect();
            self.length("array", "items", items.len(), 2, 6);
            parsed.into_iter().collect::<Option<Vec<_>>>()
        });
        let correct_index = self.integer(input.get("correctIndex"), 0, None, None);
        let seconds = self.integer(input.get("timeLimitSeconds"), 5, Some(120), Some(20));
        let points = self.integer(input.get("maxPoints"), 100, Some(5000), Some(1000));
        let question = QuestionInput {
            kind: kind?,
            prompt: prompt?,
            media: media?,
            choices: choices?,
            correct_index: correct_index?,
            seconds: seconds?,
            points: points?,
        };
        if question.correct_index >= question.choices.len() as i64 {
            self.issues
                .push("correctIndex is outside the choices array".into());
        }
        match question.kind {
            "true_false" if question.choices.len() != 2 => self
                .issues
                .push("a true/false question must have exactly two choices".into()),
            "multiple_choice" if question.choices.len() < 2 => self
                .issues
                .push("a multiple-choice question needs at least two choices".into()),
            _ => {}
        }
        Some(question)
    }
}

fn is_youtube_url(input: &str) -> bool {
    let Ok(url) = url::Url::parse(input) else {
        return false;
    };
    let id = match url.host_str() {
        Some("youtu.be" | "www.youtu.be") => {
            url.path().strip_prefix('/').map(std::borrow::Cow::Borrowed)
        }
        Some("youtube.com" | "www.youtube.com" | "m.youtube.com") if url.path() == "/watch" => url
            .query_pairs()
            .find_map(|(name, value)| (name == "v").then_some(value)),
        Some("youtube.com" | "www.youtube.com" | "m.youtube.com") => {
            let mut segments = url.path().split('/').skip(1);
            match segments.next() {
                Some("embed" | "shorts" | "live") => {
                    segments.next().map(std::borrow::Cow::Borrowed)
                }
                _ => None,
            }
        }
        _ => None,
    };
    id.is_some_and(|id| {
        id.len() == 11
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    })
}
