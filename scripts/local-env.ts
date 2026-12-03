import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");
const path = resolve(root, ".env");
if (existsSync(path)) process.loadEnvFile(path);
