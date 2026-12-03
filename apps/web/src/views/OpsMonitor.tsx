import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, api, type OpsSnapshot } from "../api";

const REFRESH_MS = 10_000;

function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = value / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount.toFixed(amount >= 100 ? 0 : 1)} ${units[unit]}`;
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function Metric({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail?: string;
}) {
  return (
    <div className="ops-metric">
      <span>{label}</span>
      <strong>{value}</strong>
      {detail && <small>{detail}</small>}
    </div>
  );
}

function Empty({ children }: { children: string }) {
  return <p className="ops-empty">{children}</p>;
}

export function OpsMonitor() {
  const [snapshot, setSnapshot] = useState<OpsSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [password, setPassword] = useState("");
  const [signInError, setSignInError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<boolean> => {
    setRefreshing(true);
    try {
      const next = await api.opsMonitor();
      setSnapshot(next);
      setError(null);
      setSignedIn(true);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setSnapshot(null);
        setSignedIn(false);
        return false;
      }
      setError(
        err instanceof Error ? err.message : "Unable to load monitoring data",
      );
      return false;
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!signedIn) return;
    const interval = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(interval);
  }, [load, signedIn]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSignInError(null);
    setRefreshing(true);
    try {
      await api.opsLogin(password);
      setPassword("");
      await load();
    } catch (err) {
      setSignInError(err instanceof Error ? err.message : "Unable to sign in");
    } finally {
      setRefreshing(false);
    }
  }

  async function signOut() {
    try {
      await api.opsLogout();
    } finally {
      setSnapshot(null);
      setSignedIn(false);
    }
  }

  return (
    <main className="screen ops-screen">
      <header className="ops-header">
        <div>
          <p className="label on-purple">Private operations</p>
          <h1 className="brand sm">Yahoot system monitor</h1>
          <p className="on-purple">
            Live app metrics. Refreshes every 10 seconds.
          </p>
        </div>
        {signedIn && (
          <div className="row ops-actions">
            <button
              className="btn ghost"
              onClick={() => void load()}
              disabled={refreshing}
            >
              {refreshing ? "Refreshing…" : "Refresh now"}
            </button>
            <button className="btn ghost" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        )}
      </header>

      {signedIn === false && (
        <form className="card ops-login stack" onSubmit={signIn}>
          <div className="stack sm-gap">
            <h2>Sign in to operations</h2>
            <p className="muted">
              Enter the private operations password. This browser stays signed
              in for 12 hours on this device.
            </p>
          </div>
          <label className="field">
            <span className="label">Operations password</span>
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={refreshing}
              required
              autoFocus
            />
          </label>
          {signInError && (
            <p className="ops-login-error" role="alert">
              {signInError}
            </p>
          )}
          <button className="btn block" disabled={refreshing} type="submit">
            {refreshing ? "Signing in…" : "Sign in"}
          </button>
        </form>
      )}

      {signedIn && error && (
        <section className="panel ops-error" role="alert">
          <strong>Monitoring data is unavailable.</strong>
          <span>{error}</span>
        </section>
      )}

      {signedIn === null && !error && (
        <p className="on-purple big dots">Loading system metrics</p>
      )}

      {snapshot && (
        <div className="ops-stack" aria-live="polite">
          <p className="ops-updated">
            Updated {new Date(snapshot.generatedAt).toLocaleTimeString()} ·
            process uptime {duration(snapshot.process.uptimeSeconds)}
          </p>

          <section className="panel ops-section" aria-labelledby="ops-process">
            <h2 id="ops-process">Server process</h2>
            <div className="ops-metrics">
              <Metric
                label="CPU host share"
                value={`${snapshot.process.cpuPercent}%`}
                detail={`${snapshot.process.cpuCores} vCPU`}
              />
              <Metric
                label="RSS memory"
                value={bytes(snapshot.process.rssBytes)}
                detail={`heap ${bytes(snapshot.process.heapUsedBytes)}`}
              />
              <Metric
                label="External memory"
                value={bytes(snapshot.process.externalBytes)}
                detail={`heap limit ${bytes(snapshot.process.heapTotalBytes)}`}
              />
            </div>
          </section>

          <section
            className="panel ops-section"
            aria-labelledby="ops-websocket"
          >
            <h2 id="ops-websocket">WebSocket</h2>
            <div className="ops-metrics">
              <Metric
                label="Connected now"
                value={snapshot.websocket.active}
                detail={`${snapshot.websocket.hosts} host · ${snapshot.websocket.players} player`}
              />
              <Metric
                label="Peak since restart"
                value={snapshot.websocket.peak}
                detail={`${snapshot.websocket.openedSinceStart} opened · ${snapshot.websocket.closedSinceStart} closed`}
              />
              <Metric
                label="Rejected / invalid"
                value={`${snapshot.websocket.rejectedUpgrades} / ${snapshot.websocket.invalidMessages}`}
                detail="upgrades / messages"
              />
              <Metric
                label="Outbound"
                value={bytes(snapshot.websocket.outboundBytes)}
                detail={`${snapshot.websocket.outboundMessages} deliveries`}
              />
            </div>
            {snapshot.websocket.closeCodes.length > 0 && (
              <p className="ops-note">
                Close codes:{" "}
                {snapshot.websocket.closeCodes
                  .map((entry) => `${entry.code} × ${entry.count}`)
                  .join(" · ")}
              </p>
            )}
          </section>

          <section className="panel ops-section" aria-labelledby="ops-traffic">
            <h2 id="ops-traffic">API traffic</h2>
            <div className="ops-metrics">
              <Metric
                label="Last 5 minutes"
                value={snapshot.http.lastFiveMinutes.requests}
                detail={`${snapshot.http.lastFiveMinutes.averageMs}ms avg · ${snapshot.http.lastFiveMinutes.p95Ms}ms p95`}
              />
              <Metric
                label="4xx / 5xx (5m)"
                value={`${snapshot.http.lastFiveMinutes.errors4xx} / ${snapshot.http.lastFiveMinutes.errors5xx}`}
              />
              <Metric
                label="Requests since restart"
                value={snapshot.http.sinceStart.requests}
                detail={`${snapshot.http.sinceStart.errors4xx} 4xx · ${snapshot.http.sinceStart.errors5xx} 5xx`}
              />
            </div>
            {snapshot.http.routes.length ? (
              <div className="ops-table-wrap">
                <table className="ops-table">
                  <thead>
                    <tr>
                      <th>Route</th>
                      <th>Requests</th>
                      <th>Errors</th>
                      <th>Avg.</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.http.routes.map((route) => (
                      <tr key={route.route}>
                        <td>
                          <code>{route.route}</code>
                        </td>
                        <td>{route.requests}</td>
                        <td>{route.errors}</td>
                        <td>{route.averageMs}ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>No API requests in the current five-minute window.</Empty>
            )}
          </section>

          <section className="panel ops-section" aria-labelledby="ops-games">
            <h2 id="ops-games">Live games</h2>
            {snapshot.games.active.length ? (
              <div className="ops-table-wrap">
                <table className="ops-table">
                  <thead>
                    <tr>
                      <th>PIN</th>
                      <th>State</th>
                      <th>Players</th>
                      <th>Last activity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.games.active.map((game) => (
                      <tr key={game.pin}>
                        <td>
                          <code>{game.pin}</code>
                        </td>
                        <td>{game.state}</td>
                        <td>{game.players}</td>
                        <td>{duration(game.idleSeconds)} ago</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>No live games.</Empty>
            )}
          </section>

          <section className="panel ops-section" aria-labelledby="ops-errors">
            <h2 id="ops-errors">Application errors</h2>
            <div className="ops-metrics">
              <Metric
                label="Last 5 minutes"
                value={snapshot.errors.lastFiveMinutes}
              />
              <Metric
                label="Since restart"
                value={snapshot.errors.sinceStart}
              />
            </div>
            {snapshot.errors.recent.length ? (
              <ul className="ops-errors">
                {snapshot.errors.recent.map((entry, index) => (
                  <li key={`${entry.at}-${index}`}>
                    <time>{new Date(entry.at).toLocaleTimeString()}</time>
                    <code>{entry.source}</code>
                    <span>{entry.message}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No application errors since the process started.</Empty>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
