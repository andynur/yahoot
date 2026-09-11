import { useEffect, useRef, useState } from "react";

/**
 * Animate a number from its previous value up to `target` over `ms`.
 *
 * `startFrom` seeds the first render, so a component that mounts already
 * showing a final score still counts up to it — the scoreboard is mounted fresh
 * each round, and without this it would simply appear with the totals on it.
 */
export function useCountUp(
  target: number,
  ms = 700,
  startFrom?: number,
): number {
  const [value, setValue] = useState(startFrom ?? target);
  const fromRef = useRef(startFrom ?? target);

  useEffect(() => {
    const from = fromRef.current;
    if (from === target) return;
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      const eased = 1 - (1 - t) ** 3;
      setValue(Math.round(from + (target - from) * eased));
      if (t < 1) raf = requestAnimationFrame(tick);
      else fromRef.current = target;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);

  return value;
}

/**
 * Has the question opened yet?
 *
 * A question is published a lead-in before the server starts accepting answers
 * (`QuestionView.startsAt`), so the room can read the prompt before the choices
 * are tappable. Flips to true on the server's instant, not after a duration the
 * client chose — a phone whose clock is skewed still follows the timer, and the
 * server rejects anything early regardless.
 */
export function useQuestionOpen(startsAt: number | undefined | null): boolean {
  const [open, setOpen] = useState(() => !startsAt || Date.now() >= startsAt);

  useEffect(() => {
    if (!startsAt || Date.now() >= startsAt) {
      setOpen(true);
      return;
    }
    setOpen(false);
    const id = setTimeout(() => setOpen(true), startsAt - Date.now());
    return () => clearTimeout(id);
  }, [startsAt]);

  return open;
}

/** Whole seconds until `at`, ticking. Used for the lead-in "5 · 4 · 3 · 2 · 1". */
export function useSecondsUntil(at: number | undefined | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!at) return;
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, [at]);
  if (!at) return 0;
  return Math.max(0, Math.ceil((at - now) / 1000));
}
