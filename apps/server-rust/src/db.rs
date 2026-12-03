use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use anyhow::{Context, Result};
use rusqlite::{Connection, TransactionBehavior};
use tokio::sync::{mpsc, oneshot};

const MIGRATIONS: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/migrations.rs"));
const QUEUE_CAPACITY: usize = 256;

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub struct Database {
    jobs: mpsc::Sender<Job>,
}

impl Database {
    pub async fn start(path: PathBuf) -> Result<(Self, thread::JoinHandle<()>)> {
        let (jobs, mut queue) = mpsc::channel::<Job>(QUEUE_CAPACITY);
        let (ready, startup) = oneshot::channel();
        let worker = thread::Builder::new()
            .name("sqlite".into())
            .spawn(move || {
                let mut connection = match open(&path) {
                    Ok(connection) => connection,
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return;
                    }
                };

                if ready.send(Ok(())).is_ok() {
                    while let Some(job) = queue.blocking_recv() {
                        job(&mut connection);
                    }
                }
            })?;
        startup
            .await
            .context("SQLite worker stopped during startup")??;
        Ok((Self { jobs }, worker))
    }

    pub async fn call<T, F>(&self, query: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
    {
        let (respond, result) = oneshot::channel();
        self.jobs
            .try_send(Box::new(move |db| {
                let _ = respond.send(query(db));
            }))
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => {
                    anyhow::anyhow!("SQLite worker queue is full")
                }
                mpsc::error::TrySendError::Closed(_) => anyhow::anyhow!("SQLite worker stopped"),
            })?;
        Ok(result.await.context("SQLite worker stopped")??)
    }
}

fn open(path: &Path) -> Result<Connection> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    let mut db = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    migrate(&mut db, MIGRATIONS)?;
    Ok(db)
}

fn migrate(db: &mut Connection, migrations: &[(&str, &str)]) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
    )",
    )?;
    for &(name, sql) in migrations {
        apply_migration(db, name, sql).with_context(|| format!("apply migration {name}"))?;
    }
    Ok(())
}

fn apply_migration(db: &mut Connection, name: &str, sql: &str) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let applied = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM _migrations WHERE name = ?1)",
        [name],
        |row| row.get::<_, bool>(0),
    )?;
    if !applied {
        tx.execute_batch(sql)?;
        tx.execute(
            "INSERT INTO _migrations (name, applied_at)
             VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
            [name],
        )?;
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_resume_from_the_existing_ledger() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        migrate(&mut db, &MIGRATIONS[..1])?;
        db.execute(
            "UPDATE _migrations SET applied_at = '2024-01-01T00:00:00.000Z'",
            [],
        )?;
        migrate(&mut db, MIGRATIONS)?;
        migrate(&mut db, MIGRATIONS)?;
        let mut stmt = db.prepare("SELECT name, applied_at FROM _migrations ORDER BY name")?;
        let ledger = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            ledger
                .iter()
                .map(|entry| entry.0.as_str())
                .collect::<Vec<_>>(),
            MIGRATIONS.iter().map(|entry| entry.0).collect::<Vec<_>>()
        );
        assert_eq!(ledger[0].1, "2024-01-01T00:00:00.000Z");
        Ok(())
    }

    #[test]
    fn failed_migration_rolls_back_ddl_and_leaves_no_ledger_entry() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        assert!(
            migrate(
                &mut db,
                &[("broken.sql", "CREATE TABLE partial (id INTEGER); BAD SQL")]
            )
            .is_err()
        );
        assert!(!db.query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'partial')
                 OR EXISTS (SELECT 1 FROM _migrations)",
            [],
            |row| row.get::<_, bool>(0),
        )?);
        Ok(())
    }
}
