import { useEffect, useState } from "react";
import { api, type ServerConfig } from "./api";

/**
 * Server settings the page needs before sign-in, fetched once per load.
 *
 * Starts closed rather than open. The common visitor is a student on the join
 * page, and a default of `true` would flash the teacher entrance at every one
 * of them for the length of a round trip before hiding it again. Guessing the
 * restrictive answer means the flash can only happen to staff, who are allowed
 * to see it anyway.
 *
 * A failed request keeps the closed default: if the server cannot be reached
 * for this, it will not honour a sign-up either.
 */
const CLOSED: ServerConfig = { registrationEnabled: false };

let cached: ServerConfig | null = null;

export function useServerConfig(): ServerConfig {
  const [config, setConfig] = useState<ServerConfig>(cached ?? CLOSED);

  useEffect(() => {
    if (cached) return;
    let alive = true;
    api
      .config()
      .then((next) => {
        cached = next;
        if (alive) setConfig(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  return config;
}
