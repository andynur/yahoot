import { useEffect, useState } from "react";

export function navigate(to: string): void {
  window.history.pushState({}, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function usePath(): string {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onChange = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onChange);
    return () => window.removeEventListener("popstate", onChange);
  }, []);
  return path;
}

/**
 * The teacher's area is a real set of URLs, not a pile of component state.
 *
 * Editing a quiz and reading a report used to live in `useState` inside the
 * dashboard, so a refresh — or the browser restoring the tab, or the back
 * button — threw the teacher back to the quiz list, halfway through writing a
 * question. Each view now has an address it can be reloaded at and linked to.
 *
 *   /host                     the quiz list
 *   /host/new                 the editor, on a blank quiz
 *   /host/quiz/<id>           the editor, on an existing one
 *   /host/reports             past games
 *   /host/reports/<id>        one game's report
 *
 * A live game deliberately has no URL of its own: which game a teacher is
 * hosting is the server's answer (`GET /api/games/active`), not the tab's, so
 * it resumes at `/host` however the page was opened.
 */
export type HostRoute =
  | { view: "list" }
  | { view: "new" }
  | { view: "edit"; id: string }
  | { view: "reports" }
  | { view: "report"; id: string };

export function parseHostRoute(path: string): HostRoute {
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
  // parts[0] is always "host" — this is only called for /host paths.
  const [, section, id] = parts;
  if (section === "new") return { view: "new" };
  if (section === "quiz" && id) return { view: "edit", id };
  if (section === "reports")
    return id ? { view: "report", id } : { view: "reports" };
  return { view: "list" };
}

export const hostPath = {
  list: "/host",
  new: "/host/new",
  edit: (id: string) => `/host/quiz/${id}`,
  reports: "/host/reports",
  report: (id: string) => `/host/reports/${id}`,
} as const;
