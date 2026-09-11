/**
 * Small, process-local operational metrics for the private ops dashboard.
 *
 * This deliberately is not a metrics platform: retaining a few minutes in
 * memory keeps the live quiz's single Bun process and SQLite database free of
 * extra services and write load. Host history and alerts belong to Beszel.
 */
import { availableParallelism } from "node:os";

const WINDOW_MS = 15 * 60 * 1000;
const ERROR_LIMIT = 50;
const ROUTE_LIMIT = 12;

type SocketRole = "host" | "player";

interface HttpSample {
  at: number;
  route: string;
  status: number;
  durationMs: number;
}

interface ErrorSample {
  at: string;
  source: string;
  message: string;
}

export interface OpsSnapshot {
  generatedAt: string;
  process: {
    uptimeSeconds: number;
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    externalBytes: number;
    cpuPercent: number;
    cpuCores: number;
  };
  http: {
    sinceStart: { requests: number; errors4xx: number; errors5xx: number };
    lastFiveMinutes: {
      requests: number;
      errors4xx: number;
      errors5xx: number;
      averageMs: number;
      p95Ms: number;
    };
    routes: Array<{
      route: string;
      requests: number;
      errors: number;
      averageMs: number;
    }>;
  };
  websocket: {
    active: number;
    hosts: number;
    players: number;
    peak: number;
    openedSinceStart: number;
    closedSinceStart: number;
    rejectedUpgrades: number;
    invalidMessages: number;
    outboundMessages: number;
    outboundBytes: number;
    closeCodes: Array<{ code: number; count: number }>;
  };
  errors: {
    sinceStart: number;
    lastFiveMinutes: number;
    recent: ErrorSample[];
  };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0
  );
}

/** Keeps only bounded, sanitized operational data in the Bun process. */
export class OpsMonitor {
  private readonly cpuCores = Math.max(1, availableParallelism());
  private lastCpu = process.cpuUsage();
  private lastCpuAt = performance.now();
  private cpuPercent = 0;
  private httpSamples: HttpSample[] = [];
  private errorSamples: ErrorSample[] = [];
  private errorTimes: number[] = [];
  private requests = 0;
  private errors4xx = 0;
  private errors5xx = 0;
  private activeHosts = 0;
  private activePlayers = 0;
  private peak = 0;
  private opened = 0;
  private closed = 0;
  private rejectedUpgrades = 0;
  private invalidMessages = 0;
  private outboundMessages = 0;
  private outboundBytes = 0;
  private closeCodes = new Map<number, number>();
  private errors = 0;

  recordHttp(route: string, status: number, durationMs: number): void {
    const now = Date.now();
    this.requests += 1;
    if (status >= 500) this.errors5xx += 1;
    else if (status >= 400) this.errors4xx += 1;
    this.httpSamples.push({
      at: now,
      route: this.routeName(route),
      status,
      durationMs: Math.max(0, Math.round(durationMs)),
    });
    this.trim(now);
  }

  recordWsOpen(role: SocketRole): void {
    if (role === "host") this.activeHosts += 1;
    else this.activePlayers += 1;
    this.opened += 1;
    this.peak = Math.max(this.peak, this.activeHosts + this.activePlayers);
  }

  recordWsClose(role: SocketRole, code: number): void {
    if (role === "host") this.activeHosts = Math.max(0, this.activeHosts - 1);
    else this.activePlayers = Math.max(0, this.activePlayers - 1);
    this.closed += 1;
    this.closeCodes.set(code, (this.closeCodes.get(code) ?? 0) + 1);
  }

  recordWsRejectedUpgrade(): void {
    this.rejectedUpgrades += 1;
  }

  recordWsInvalidMessage(): void {
    this.invalidMessages += 1;
  }

  recordWsOutbound(bytes: number, recipients = 1): void {
    this.outboundMessages += Math.max(0, recipients);
    this.outboundBytes += Math.max(0, bytes) * Math.max(0, recipients);
  }

  recordError(source: string, error: unknown): void {
    const now = Date.now();
    const message = error instanceof Error ? error.message : String(error);
    this.errors += 1;
    this.errorTimes.push(now);
    this.errorSamples.unshift({
      at: new Date(now).toISOString(),
      source: source.slice(0, 80),
      // The dashboard is operational evidence, not a place for stack traces,
      // request bodies, credentials, or unbounded third-party error strings.
      message: message.replace(/[\r\n]+/g, " ").slice(0, 280),
    });
    if (this.errorSamples.length > ERROR_LIMIT)
      this.errorSamples.length = ERROR_LIMIT;
    this.trim(now);
  }

  snapshot(): OpsSnapshot {
    const now = Date.now();
    this.sampleCpu();
    this.trim(now);

    const fiveMinutesAgo = now - 5 * 60 * 1000;
    const recent = this.httpSamples.filter(
      (sample) => sample.at >= fiveMinutesAgo,
    );
    const durations = recent.map((sample) => sample.durationMs);
    const routeTotals = new Map<
      string,
      { requests: number; errors: number; totalMs: number }
    >();
    for (const sample of recent) {
      const total = routeTotals.get(sample.route) ?? {
        requests: 0,
        errors: 0,
        totalMs: 0,
      };
      total.requests += 1;
      total.errors += sample.status >= 400 ? 1 : 0;
      total.totalMs += sample.durationMs;
      routeTotals.set(sample.route, total);
    }

    const memory = process.memoryUsage();
    return {
      generatedAt: new Date(now).toISOString(),
      process: {
        uptimeSeconds: Math.round(process.uptime()),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        cpuPercent: this.cpuPercent,
        cpuCores: this.cpuCores,
      },
      http: {
        sinceStart: {
          requests: this.requests,
          errors4xx: this.errors4xx,
          errors5xx: this.errors5xx,
        },
        lastFiveMinutes: {
          requests: recent.length,
          errors4xx: recent.filter(
            (sample) => sample.status >= 400 && sample.status < 500,
          ).length,
          errors5xx: recent.filter((sample) => sample.status >= 500).length,
          averageMs: durations.length
            ? Math.round(
                durations.reduce((sum, value) => sum + value, 0) /
                  durations.length,
              )
            : 0,
          p95Ms: percentile(durations, 0.95),
        },
        routes: [...routeTotals.entries()]
          .map(([route, total]) => ({
            route,
            requests: total.requests,
            errors: total.errors,
            averageMs: Math.round(total.totalMs / total.requests),
          }))
          .sort((a, b) => b.requests - a.requests)
          .slice(0, ROUTE_LIMIT),
      },
      websocket: {
        active: this.activeHosts + this.activePlayers,
        hosts: this.activeHosts,
        players: this.activePlayers,
        peak: this.peak,
        openedSinceStart: this.opened,
        closedSinceStart: this.closed,
        rejectedUpgrades: this.rejectedUpgrades,
        invalidMessages: this.invalidMessages,
        outboundMessages: this.outboundMessages,
        outboundBytes: this.outboundBytes,
        closeCodes: [...this.closeCodes.entries()]
          .map(([code, count]) => ({ code, count }))
          .sort((a, b) => b.count - a.count),
      },
      errors: {
        sinceStart: this.errors,
        lastFiveMinutes: this.errorTimes.filter((at) => at >= fiveMinutesAgo)
          .length,
        recent: this.errorSamples,
      },
    };
  }

  private routeName(pathname: string): string {
    if (pathname.startsWith("/api/quizzes/")) return "/api/quizzes/:id";
    if (pathname.startsWith("/api/games/") && pathname !== "/api/games/active")
      return "/api/games/:pin";
    if (pathname.startsWith("/api/sessions/"))
      return "/api/sessions/:id/report";
    if (pathname.startsWith("/api/public/results/"))
      return "/api/public/results/:token";
    return pathname;
  }

  private sampleCpu(): void {
    const now = performance.now();
    const elapsedUs = (now - this.lastCpuAt) * 1000;
    if (elapsedUs < 1000) return;
    const usage = process.cpuUsage(this.lastCpu);
    const usedUs = usage.user + usage.system;
    this.cpuPercent =
      Math.round((usedUs / elapsedUs / this.cpuCores) * 1000) / 10;
    this.lastCpu = process.cpuUsage();
    this.lastCpuAt = now;
  }

  private trim(now: number): void {
    const cutoff = now - WINDOW_MS;
    this.httpSamples = this.httpSamples.filter((sample) => sample.at >= cutoff);
    this.errorTimes = this.errorTimes.filter((at) => at >= cutoff);
  }
}

export const opsMonitor = new OpsMonitor();
