import { useState } from "react";
import { normalizePin } from "@shared/wire";
import { navigate } from "../router";
import { useServerConfig } from "../useServerConfig";

export function Home() {
  const [pin, setPin] = useState("");
  const { registrationEnabled } = useServerConfig();

  return (
    <div className="screen center">
      <h1 className="brand">
        <span className="k">Y</span>ahoot
      </h1>
      <p className="tagline">Host on the big screen · play on your device</p>

      <form
        className="card stack"
        onSubmit={(e) => {
          e.preventDefault();
          const clean = normalizePin(pin);
          if (clean) navigate(`/play?pin=${encodeURIComponent(clean)}`);
        }}
      >
        <label className="label" htmlFor="pin">
          Game PIN
        </label>
        <input
          id="pin"
          className="input big"
          inputMode="numeric"
          autoComplete="off"
          placeholder="123 456"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
        />
        <button className="btn dark block lg" type="submit">
          Enter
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
          I&apos;m the teacher — host a game
        </button>
      )}
    </div>
  );
}
