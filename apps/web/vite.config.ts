import { glob, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { webInputHash } from "../../scripts/web-build-inputs.ts";

const root = import.meta.dirname;
const outdir = join(root, "dist");

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, resolve(root, "../.."), "");
  const production = command === "build";
  return {
    publicDir: "src/static",
    plugins: [
      react(),
      {
        name: "yahoot-web-assets",
        transformIndexHtml: {
          order: "post",
          handler(html) {
            const base = env.PUBLIC_URL?.trim().replace(/\/+$/, "");
            if (!base) return html;
            const origin = new URL(base);
            if (
              !["http:", "https:"].includes(origin.protocol) ||
              origin.origin !== base
            ) {
              throw new Error("PUBLIC_URL must be an HTTP(S) origin");
            }
            return html.replace(
              /(<meta\s+(?:property|name)="(?:og:image|twitter:image)"\s+content=")(\/[^"]*)/g,
              (_match, head: string, path: string) => `${head}${base}${path}`,
            );
          },
        },
        async closeBundle() {
          if (!production) return;
          for await (const file of glob("**/*.{js,css,html,svg,json,txt}", {
            cwd: outdir,
          })) {
            const path = join(outdir, file);
            const bytes = await readFile(path);
            if (
              file.endsWith(".js") &&
              /ZodError|\$ZodString|safeParse|demo1234/.test(bytes.toString())
            ) {
              throw new Error(
                `Unexpected validator or demo credential in ${file}`,
              );
            }
            if (bytes.length < 1024) continue;
            await Promise.all([
              writeFile(`${path}.gz`, gzipSync(bytes, { level: 9 })),
              writeFile(
                `${path}.br`,
                brotliCompressSync(bytes, {
                  params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
                }),
              ),
            ]);
          }
          await writeFile(
            join(outdir, ".source-sha256"),
            `${await webInputHash()}\n`,
          );
        },
      },
    ],
    resolve: { alias: { "@shared": resolve(root, "../../packages/shared") } },
    define: { YAHOOT_SAME_ORIGIN: JSON.stringify(production) },
    server: {
      host: true,
      port: Number(env.WEB_PORT ?? 3001),
      strictPort: true,
    },
    build: { assetsInlineLimit: 0 },
  };
});
