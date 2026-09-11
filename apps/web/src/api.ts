import type { QuestionKind, QuestionMedia } from "@shared/protocol";
import type { QuizTheme } from "@shared/wire";
import { API_BASE } from "./config";

const TOKEN_KEY = "yahoot:token";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);
export const setToken = (token: string | null): void => {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new ApiError(
      (body.error as string) ?? `request failed (${res.status})`,
      res.status,
    );
  return body as T;
}

export interface QuizSummary {
  id: string;
  title: string;
  question_count: number;
  created_at: string;
  updated_at: string;
  theme: QuizTheme;
  defaultTimeLimitSeconds: number;
  defaultMaxPoints: number;
}

/** A question as the editor holds it (camelCase, matches the REST body). */
export interface QuestionDraft {
  id?: string;
  kind: QuestionKind;
  prompt: string;
  media: QuestionMedia;
  choices: string[];
  correctIndex: number;
  timeLimitSeconds: number;
  maxPoints: number;
}

export interface QuizDetail {
  id: string;
  title: string;
  created_at: string;
  theme: QuizTheme;
  defaultTimeLimitSeconds: number;
  defaultMaxPoints: number;
  questions: QuestionDraft[];
}

export interface QuizPayload {
  title: string;
  defaultTimeLimitSeconds: number;
  defaultMaxPoints: number;
  theme: QuizTheme;
  questions: QuestionDraft[];
}

export interface AuthResponse {
  token: string;
  teacher: { id: string; email: string };
}

export interface CreatedGame {
  pin: string;
  sessionId: string;
  quizTitle: string;
  theme: QuizTheme;
  /** True when the server handed back a game that was already running. */
  resumed?: boolean;
}

export function blankQuestion(
  kind: QuestionKind = "multiple_choice",
  defaults: { timeLimitSeconds?: number; maxPoints?: number } = {},
): QuestionDraft {
  return {
    kind,
    prompt: "",
    media: { kind: "none" },
    choices: kind === "true_false" ? ["True", "False"] : ["", "", "", ""],
    correctIndex: 0,
    timeLimitSeconds: defaults.timeLimitSeconds ?? 20,
    maxPoints: defaults.maxPoints ?? 1000,
  };
}

export interface SessionSummary {
  id: string;
  pin: string;
  status: string;
  quizTitle: string;
  createdAt: string;
  endedAt: string | null;
  playerCount: number;
  topScore: number;
  /** The published podium's token, or null if this game was never shared. */
  shareToken: string | null;
}

export interface TeacherStats {
  quizzes: number;
  gamesPlayed: number;
  /** One row per player per game — the same student counts once each lesson. */
  playerEntries: number;
  biggestClass: number;
  lastPlayed: string | null;
}

export interface SessionReport {
  session: {
    id: string;
    pin: string;
    status: string;
    quizTitle: string;
    createdAt: string;
    endedAt: string | null;
    shareToken: string | null;
  };
  results: Array<{
    playerId: string;
    nickname: string;
    score: number;
    rank: number;
    correctCount: number;
  }>;
  questions: Array<{
    questionId: string;
    index: number;
    prompt: string;
    kind: string | null;
    answered: number;
    correct: number;
    correctPct: number;
    averagePoints: number;
  }>;
}

/** One row of a published result page. No player id — see the server route. */
export interface PublicResultPlayer {
  nickname: string;
  avatar: string;
  score: number;
  rank: number;
  correctCount: number;
}

export interface PublicResults {
  quizTitle: string;
  theme: QuizTheme;
  endedAt: string | null;
  questionCount: number;
  players: PublicResultPlayer[];
}

/** Server settings the page needs before anyone has signed in. */
export interface ServerConfig {
  registrationEnabled: boolean;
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
    recent: Array<{ at: string; source: string; message: string }>;
  };
  games: {
    active: Array<{
      pin: string;
      state: string;
      players: number;
      idleSeconds: number;
    }>;
  };
}

export const api = {
  config: () => request<ServerConfig>("/api/config"),
  opsLogin: (password: string) =>
    request<{ ok: true }>("/api/ops/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  opsLogout: () => request<{ ok: true }>("/api/ops/logout", { method: "POST" }),
  opsMonitor: () => request<OpsSnapshot>("/api/ops/monitor"),
  register: (email: string, password: string) =>
    request<AuthResponse>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    request<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),

  listQuizzes: () => request<{ quizzes: QuizSummary[] }>("/api/quizzes"),
  getQuiz: (id: string) => request<{ quiz: QuizDetail }>(`/api/quizzes/${id}`),
  createQuiz: (payload: QuizPayload) =>
    request<{ id: string }>("/api/quizzes", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateQuiz: (id: string, payload: QuizPayload) =>
    request<{ ok: true }>(`/api/quizzes/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  deleteQuiz: (id: string) =>
    request<{ ok: true }>(`/api/quizzes/${id}`, { method: "DELETE" }),

  listSessions: () => request<{ sessions: SessionSummary[] }>("/api/sessions"),

  /** Running totals for the dashboard header. */
  stats: () => request<TeacherStats>("/api/stats"),
  getSessionReport: (id: string) =>
    request<SessionReport>(`/api/sessions/${id}/report`),

  /**
   * Publish this game's results at a public link, or return the existing one.
   * Only valid once the game has ended.
   */
  shareResults: (pin: string) =>
    request<{ token: string }>(`/api/games/${pin}/share`, { method: "POST" }),

  /** Withdraw the public link. The URL stops working immediately. */
  unshareResults: (pin: string) =>
    request<{ ok: true }>(`/api/games/${pin}/share`, { method: "DELETE" }),

  /** Read a published result page. No authentication — the token is the key. */
  getPublicResults: (token: string) =>
    request<PublicResults>(`/api/public/results/${encodeURIComponent(token)}`),

  createGame: (quizId: string) =>
    request<CreatedGame>("/api/games", {
      method: "POST",
      body: JSON.stringify({ quizId }),
    }),

  /**
   * The game this teacher is hosting right now, if any.
   *
   * The host page asks on load so a browser refresh returns to the live PIN
   * instead of the dashboard — the class is looking at that number on the wall.
   */
  activeGame: () => request<{ game: CreatedGame | null }>("/api/games/active"),

  /** End a game from the lobby — the state machine has no other way out. */
  closeGame: (pin: string) =>
    request<{ ok: true }>(`/api/games/${pin}`, { method: "DELETE" }),

  /**
   * Upload an image file. Returns the `/uploads/…` path to store as media.url,
   * plus the size the server actually kept — it re-encodes what it receives, so
   * this is smaller than what we sent, and it is the number students pay for.
   */
  async uploadImage(file: File): Promise<{ url: string; bytes: number }> {
    const token = getToken();
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${API_BASE}/api/uploads`, {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: form,
    });
    const body = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!res.ok)
      throw new Error(
        (body.error as string) ?? `upload failed (${res.status})`,
      );
    return {
      url: body.url as string,
      bytes: (body.bytes as number) ?? file.size,
    };
  },
};
