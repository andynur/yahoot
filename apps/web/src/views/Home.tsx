import { useState } from "react";
import { normalizePin, PIN_LENGTH } from "@shared/wire";
import { LanguageToggle } from "../components/LanguageToggle";
import { useT } from "../i18n";
import { navigate } from "../router";
import { useServerConfig } from "../useServerConfig";

export function Home() {
  const t = useT();
  const [pin, setPin] = useState("");
  const { registrationEnabled } = useServerConfig();

  return (
    <div className="screen center">
      <h1 className="brand">
        <span className="k">Y</span>ahoot
      </h1>
      <p className="tagline">{t("home.tagline2")}</p>

      <form
        className="card stack"
        onSubmit={(e) => {
          e.preventDefault();
          const clean = normalizePin(pin);
          if (clean) navigate(`/play?pin=${encodeURIComponent(clean)}`);
        }}
      >
        <label className="label" htmlFor="pin">
          {t("play.pinLabel")}
        </label>
        <input
          id="pin"
          className="input big pin-input"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          maxLength={PIN_LENGTH}
          placeholder="123456"
          value={pin}
          onChange={(e) => setPin(normalizePin(e.target.value))}
        />
        <button className="btn dark block lg" type="submit">
          {t("play.enter")}
        </button>
      </form>

      {/*
        With sign-up closed this is a door only staff can open, and this page is
        what a whole class is looking at. /host still answers directly, so a
        teacher can bookmark it — hiding the link declutters the student view,
        it does not guard the route. The account check does that.
      */}
      {registrationEnabled && (
        <button className="link" onClick={() => navigate("/host")}>
          {t("home.host")}
        </button>
      )}

      <div className="auth-lang">
        <LanguageToggle />
      </div>
    </div>
  );
}
