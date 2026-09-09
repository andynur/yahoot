import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LeaderboardRow } from "@shared/protocol";
import { useCountUp } from "../hooks";
import { RankDelta } from "./RankDelta";

/** How long the scores spend counting up. The tick sound is scheduled to match. */
export const SCORE_COUNT_MS = 900;

/**
 * How long the old standings stay on screen before the rows rearrange.
 *
 * The whole point of the scoreboard is watching someone overtake someone else,
 * and you cannot watch that if the new order is already there when you look. So
 * the list is drawn in the *previous* order first, then re-sorted — the move
 * itself is what the room reacts to.
 */
const REORDER_AFTER_MS = 420;
const REORDER_MS = 620;

export function Leaderboard({
  rows,
  highlightId,
  limit = 8,
}: {
  rows: LeaderboardRow[];
  highlightId?: string | null;
  limit?: number;
}) {
  // Identity of the standings, not of the array: the socket hands us a new
  // array on every message, and re-running the reshuffle for an unchanged
  // scoreboard would make it twitch.
  const signature = rows
    .slice(0, limit)
    .map((r) => `${r.playerId}:${r.score}`)
    .join("|");

  const [reordered, setReordered] = useState(false);
  useEffect(() => {
    setReordered(false);
    const t = setTimeout(() => setReordered(true), REORDER_AFTER_MS);
    return () => clearTimeout(t);
  }, [signature]);

  const shown = useMemo(() => {
    const top = rows.slice(0, limit);
    if (reordered) return top;
    // `previousRank` is null on the first scoreboard of a game — then the old
    // order and the new one are the same thing, and nothing appears to move.
    return [...top].sort(
      (a, b) => (a.previousRank ?? a.rank) - (b.previousRank ?? b.rank),
    );
  }, [rows, limit, reordered]);

  const nodes = useRef(new Map<string, HTMLLIElement>());
  const lastTop = useRef(new Map<string, number>());
  const order = shown.map((r) => r.playerId).join(",");

  /*
   * FLIP: measure where each row was, let React put it where it belongs, then
   * animate the difference away. Keyed on the order alone — during the count-up
   * the list re-renders many times a second, and measuring every row on every
   * one of those would force a layout for no movement.
   */
  useLayoutEffect(() => {
    const still = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    for (const [id, el] of nodes.current) {
      const top = el.getBoundingClientRect().top;
      const was = lastTop.current.get(id);
      if (!still && was !== undefined && Math.abs(was - top) > 1) {
        el.animate(
          [
            { transform: `translateY(${was - top}px)` },
            { transform: "translateY(0)" },
          ],
          { duration: REORDER_MS, easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" },
        );
      }
      lastTop.current.set(id, top);
    }
  }, [order]);

  return (
    <ol className="leaderboard">
      {shown.map((r) => (
        <li
          key={r.playerId}
          ref={(el) => {
            if (el) nodes.current.set(r.playerId, el);
            else nodes.current.delete(r.playerId);
          }}
          className={r.playerId === highlightId ? "me" : undefined}
        >
          <span className="rank">{r.rank}</span>
          <span className="nick">
            <span className="avatar-chip">{r.avatar}</span>
            {r.nickname}
          </span>
          <RankDelta row={r} />
          <Score value={r.score} />
        </li>
      ))}
    </ol>
  );
}

/** The score, counted up from zero so the total lands rather than appears. */
function Score({ value }: { value: number }) {
  const shown = useCountUp(value, SCORE_COUNT_MS, 0);
  return <span className="score">{shown.toLocaleString()}</span>;
}
