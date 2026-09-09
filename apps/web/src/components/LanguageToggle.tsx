import { LANG_NAME, LANGS, setLang, useLang, type Lang } from "../i18n";

/**
 * Flags drawn, not typed.
 *
 * 🇬🇧 and 🇮🇩 are regional-indicator pairs, and Windows renders them as the
 * letters "GB" and "ID" — no flag at all. On the one platform a school laptop is
 * most likely to be running, the emoji version of this control would be two
 * pairs of letters. Twelve elements of SVG is the cost of it working everywhere.
 */
function Flag({ lang }: { lang: Lang }) {
  if (lang === "id") {
    return (
      <svg viewBox="0 0 20 14" className="flag" aria-hidden="true">
        <rect width="20" height="7" fill="#ce1126" />
        <rect y="7" width="20" height="7" fill="#fff" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 14" className="flag" aria-hidden="true">
      <rect width="20" height="14" fill="#012169" />
      {/* white saltire, then the red one over it */}
      <path d="M0 0 20 14M20 0 0 14" stroke="#fff" strokeWidth="2.8" />
      <path d="M0 0 20 14M20 0 0 14" stroke="#c8102e" strokeWidth="1.4" />
      {/* white cross, then red */}
      <path d="M10 0V14M0 7H20" stroke="#fff" strokeWidth="4.6" />
      <path d="M10 0V14M0 7H20" stroke="#c8102e" strokeWidth="2.6" />
    </svg>
  );
}

/**
 * Language switch for the teacher's menu bar.
 *
 * Both options are always visible rather than hidden behind a dropdown: there
 * are exactly two, and the one you want is the one you are not currently using
 * — a menu would be one more click to say something a pair of flags says at a
 * glance.
 */
export function LanguageToggle() {
  const lang = useLang();

  return (
    <div className="lang-toggle" role="group" aria-label="Language">
      {LANGS.map((code) => (
        <button
          key={code}
          type="button"
          className={`lang-btn${code === lang ? " on" : ""}`}
          aria-pressed={code === lang}
          title={LANG_NAME[code]}
          onClick={() => setLang(code)}
        >
          <Flag lang={code} />
          <span className="lang-code">{code.toUpperCase()}</span>
        </button>
      ))}
    </div>
  );
}
