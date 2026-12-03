use std::{
    env,
    path::{self, PathBuf},
};

use anyhow::{Context, Result};

pub struct Config {
    pub bind_host: String,
    pub port: u16,
    pub database_path: PathBuf,
    pub registration_enabled: bool,
    pub jwt_secret: String,
    pub ops_password_hash: Option<String>,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let port = env::var("PORT")
            .or_else(|_| env::var("SERVER_PORT"))
            .unwrap_or_else(|_| "3020".into());
        let registration = env::var("ALLOW_REGISTRATION").unwrap_or_default();
        let database_path =
            env::var_os("DATABASE_PATH").unwrap_or_else(|| "./data/yahoot.db".into());
        let jwt_secret = env::var("JWT_SECRET").unwrap_or_default();
        anyhow::ensure!(
            !jwt_secret.is_empty(),
            "missing required env var: JWT_SECRET"
        );
        Ok(Self {
            bind_host: env::var("BIND_HOST").unwrap_or_else(|_| "0.0.0.0".into()),
            port: port
                .trim()
                .parse()
                .context("PORT or SERVER_PORT must be a valid port")?,
            database_path: path::absolute(database_path).context("resolve DATABASE_PATH")?,
            jwt_secret,
            ops_password_hash: env::var("OPS_PASSWORD_HASH")
                .ok()
                .filter(|hash| !hash.is_empty()),
            registration_enabled: !matches!(
                registration.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            ),
        })
    }
}
