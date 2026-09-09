import { useEffect, useRef, useSyncExternalStore } from "react";
import { useT, type Key } from "../i18n";

/**
 * The app's own alert/confirm, in the game's own clothes.
 *
 * `window.confirm` is a grey operating-system box in the middle of a purple
 * quiz — and on a projector it is the one thing on screen that does not belong
 * to the app. This is the same question asked in the same visual language: a
 * card, an emoji big enough to read from the back of the room, and the chunky
 * buttons everything else here uses.
 *
 * Built on the native `<dialog>` element deliberately. `showModal()` brings the
 * focus trap, Escape-to-dismiss, inertness of the page behind, and top-layer
 * stacking that would otherwise be a few hundred lines of our own — all of it
 * already tested by the browser, and none of it in the bundle.
 */
export interface DialogRequest {
  /** Big, wordless, and the first thing read. */
  emoji?: string;
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Paints the confirm button as a destructive action. */
  danger?: boolean;
  /** An alert has one button and resolves true when dismissed. */
  alert?: boolean;
}

type Pending = DialogRequest & { resolve: (ok: boolean) => void };

let pending: Pending | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Ask the question. `await`s to true/false exactly like `window.confirm`, so a
 * call site reads the same way it did before.
 *
 * A second request while one is open resolves the first as cancelled rather
 * than queueing: two stacked modals is never the intent, and a silently dropped
 * promise would leave its caller awaiting forever.
 */
export function confirmDialog(request: DialogRequest): Promise<boolean> {
  pending?.resolve(false);
  return new Promise<boolean>((resolve) => {
    pending = { ...request, resolve };
    emit();
  });
}

/** One button, nothing to decide. */
export function alertDialog(
  request: Omit<DialogRequest, "alert">,
): Promise<boolean> {
  return confirmDialog({ ...request, alert: true });
}

function settle(ok: boolean): void {
  const p = pending;
  pending = null;
  emit();
  p?.resolve(ok);
}

/**
 * Mounted once, at the root. Renders whatever question is currently pending.
 */
export function DialogHost() {
  const t = useT();
  const request = useSyncExternalStore(
    subscribe,
    () => pending,
    () => null,
  );
  const ref = useRef<HTMLDialogElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!request) {
      if (el.open) el.close();
      return;
    }
    if (!el.open) el.showModal();
    /*
     * Where the keyboard lands is a safety decision, not a convenience one.
     *
     * A destructive question opens focused on Cancel, so the reflex press of
     * Enter — the one that got the teacher here — cannot delete a term's work.
     * Everything else opens on the confirm button, because there the only
     * answer is "yes, I have read it". React's `autoFocus` cannot do this: the
     * buttons mount before `showModal()`, which then moves focus itself.
     */
    const target = request.danger ? cancelRef.current : confirmRef.current;
    target?.focus();
  }, [request]);

  // Escape and the backdrop both count as "no". `cancel` fires for Escape;
  // without this the element would close while the promise stayed unresolved.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onCancel = (e: Event) => {
      e.preventDefault();
      settle(false);
    };
    el.addEventListener("cancel", onCancel);
    return () => el.removeEventListener("cancel", onCancel);
  }, []);

  const label = (given: string | undefined, fallback: Key) =>
    given ?? t(fallback);

  return (
    <dialog className="dialog" ref={ref} aria-labelledby="dialog-title">
      {request && (
        <div className="dialog-card">
          {request.emoji && (
            <div className="dialog-emoji" aria-hidden="true">
              {request.emoji}
            </div>
          )}
          <h2 className="dialog-title" id="dialog-title">
            {request.title}
          </h2>
          {request.body && <p className="dialog-body">{request.body}</p>}
          <div className="dialog-actions">
            {!request.alert && (
              <button
                type="button"
                className="btn ghost on-paper"
                ref={cancelRef}
                onClick={() => settle(false)}
              >
                {label(request.cancelLabel, "common.cancel")}
              </button>
            )}
            <button
              type="button"
              className={`btn ${request.danger ? "danger" : "green"}`}
              ref={confirmRef}
              onClick={() => settle(true)}
            >
              {label(request.confirmLabel, "dialog.ok")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
