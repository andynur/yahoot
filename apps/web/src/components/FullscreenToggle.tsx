import { useEffect, useState } from "react";

/**
 * Safari (macOS and iPadOS) still ships only the webkit-prefixed half of the
 * Fullscreen API, and a projector-driving MacBook is exactly the machine this
 * button exists for — so every call is tried unprefixed first, prefixed second.
 */
type FsElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};
type FsDocument = Document & {
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
};

function currentElement(): Element | null {
  const d = document as FsDocument;
  return d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
}

function supported(): boolean {
  const d = document as FsDocument;
  const root = document.documentElement as FsElement;
  return Boolean(
    (d.fullscreenEnabled && root.requestFullscreen) ||
    (d.webkitFullscreenEnabled && root.webkitRequestFullscreen),
  );
}

async function toggle(): Promise<void> {
  const d = document as FsDocument;
  const root = document.documentElement as FsElement;
  try {
    if (currentElement()) {
      await (d.exitFullscreen?.() ?? d.webkitExitFullscreen?.());
    } else {
      await (root.requestFullscreen?.() ?? root.webkitRequestFullscreen?.());
    }
  } catch {
    // A browser may refuse (no user gesture, or a kiosk policy). Nothing to do
    // but leave the page as it was — the presentation still fits the viewport.
  }
}

/**
 * Fixed button that puts the host screen into real fullscreen, so a projector
 * shows the game and not the teacher's tab strip and bookmarks bar. `F` does
 * the same thing from the keyboard, which is easier to hit than a corner button
 * when the laptop is behind you.
 */
export function FullscreenToggle() {
  const [on, setOn] = useState(() => currentElement() !== null);
  const [canFullscreen] = useState(supported);

  useEffect(() => {
    if (!canFullscreen) return;
    const sync = () => setOn(currentElement() !== null);
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "f" && e.key !== "F") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Never steal the key from someone typing a quiz title or a nickname.
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable)
        return;
      e.preventDefault();
      void toggle();
    };
    window.addEventListener("keydown", onKey);

    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
      window.removeEventListener("keydown", onKey);
    };
  }, [canFullscreen]);

  if (!canFullscreen) return null;

  return (
    <button
      type="button"
      className="fs-toggle"
      aria-pressed={on}
      aria-label={on ? "Exit fullscreen" : "Present fullscreen"}
      title={on ? "Exit fullscreen (F)" : "Present fullscreen (F)"}
      onClick={() => void toggle()}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        {on ? (
          <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
        ) : (
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
        )}
      </svg>
    </button>
  );
}
