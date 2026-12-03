import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import {
  buildLegacyFixture,
  fixtureGif,
  fixturePassword,
} from "./rust-legacy-fixture";
import { withRustServer } from "./rust-test-server";

const contract = JSON.parse(
  await readFile(
    new URL(
      "../docs/rust-migration/fixtures/bun-contract.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const secret = "yahoot-rust-media-fixture-secret";
const maxBytes = 10 * 1024 * 1024;
const index = "<!doctype html><title>Yahoot fixture</title>";
const asset = "console.log('fixture');\n";
const temp = await mkdtemp(join(tmpdir(), "yahoot-rust-media-"));

function bmp(width: number, height: number) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const bytes = Buffer.alloc(54 + row * height);
  bytes.write("BM");
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  for (let i = 54; i < bytes.length; i++) bytes[i] = (i * 2654435761) % 251;
  return bytes;
}

function imageForm(bytes: Uint8Array<ArrayBuffer>) {
  const form = new FormData();
  form.set("file", new File([bytes], "picture.bin", { type: "text/plain" }));
  return form;
}

async function snapshot(response: Response, includeHeaders = false) {
  const contentType = response.headers.get("content-type");
  const body = contentType?.startsWith("image/")
    ? Buffer.from(await response.bytes()).toString("base64")
    : contentType === "application/json"
      ? await response.json()
      : await response.text();
  const headers = includeHeaders
    ? Object.fromEntries(
        [
          "content-encoding",
          "cache-control",
          "vary",
          "x-content-type-options",
        ].map((key) => [key, response.headers.get(key)]),
      )
    : undefined;
  return {
    status: response.status,
    contentType,
    body,
    ...(headers && { headers }),
  };
}

try {
  const { databasePath, uploads } = await buildLegacyFixture(
    join(temp, "legacy"),
  );
  const web = join(temp, "web");
  await mkdir(join(web, "fonts"), { recursive: true });
  await Promise.all([
    writeFile(join(web, "index.html"), index),
    writeFile(join(web, "index.html.br"), brotliCompressSync(index)),
    writeFile(join(web, "app-12345678.js"), asset),
    writeFile(join(web, "app-12345678.js.br"), brotliCompressSync(asset)),
    writeFile(join(web, "app-12345678.js.gz"), gzipSync(asset)),
    writeFile(join(web, "robots.txt"), "User-agent: *\n"),
    writeFile(join(web, "fonts", "fixture.woff2"), "synthetic font fixture"),
  ]);
  process.env.UPLOAD_DIR = uploads;
  process.env.WEB_DIST = web;
  process.env.NODE_ENV = "production";
  process.env.WEB_ORIGIN = "https://yahoot.example.test";
  let uploadedGif: string | undefined;

  await withRustServer(databasePath, secret, async (base) => {
    const request = (path: string, init?: RequestInit) =>
      fetch(base + path, { signal: AbortSignal.timeout(10000), ...init });
    const staticCases = [
      ["SPA deep link", "/results/example", "identity"],
      ["Brotli asset", "/app-12345678.js", "gzip, br"],
      ["gzip asset", "/app-12345678.js", "gzip"],
      ["plain asset", "/app-12345678.js", "identity"],
      ["missing asset", "/missing.js", "identity"],
      ["direct gzip path", "/app-12345678.js.gz", "identity"],
      ["legacy upload", "/uploads/fixture.gif", "identity"],
      ["missing upload", "/uploads/missing.gif", "identity"],
    ] as const;
    for (const [name, path, encoding] of staticCases) {
      const response = await request(path, {
        headers: { "accept-encoding": encoding },
      });
      assert.deepEqual(
        await snapshot(response, true),
        contract.rest[name],
        name,
      );
    }
    for (const path of ["/uploads", "/api/unknown", "/app-12345678.js.br"]) {
      assert.equal((await request(path)).status, 404, path);
    }
    const page = await request("/teacher/quizzes", {
      headers: { "accept-encoding": "br" },
    });
    assert.equal(page.headers.get("content-encoding"), "br");
    assert.equal(page.headers.get("cache-control"), "no-cache");
    assert.equal(await page.text(), index);

    const head = await request("/app-12345678.js", {
      method: "HEAD",
      headers: { "accept-encoding": "gzip" },
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-encoding"), "gzip");
    assert.equal(
      Number(head.headers.get("content-length")),
      gzipSync(asset).length,
    );
    assert.equal(await head.text(), "");
    const robots = await request("/robots.txt");
    assert.equal(robots.headers.get("cache-control"), "public, max-age=3600");
    assert.equal(
      robots.headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    const font = await request("/fonts/fixture.woff2");
    assert.equal(
      font.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(font.headers.get("content-type"), "font/woff2");

    const preflight = await request("/api/uploads", {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:3001",
        "access-control-request-method": "POST",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      process.env.WEB_ORIGIN,
    );
    assert.equal(preflight.headers.get("access-control-max-age"), "86400");
    assert.equal(preflight.headers.get("vary"), "Origin");

    const anon = await request("/api/uploads", { method: "POST" });
    assert.deepEqual(await snapshot(anon), contract.rest["anonymous upload"]);
    const login = await request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "teacher@example.test",
        password: fixturePassword,
      }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const upload = (body: BodyInit) =>
      request("/api/uploads", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body,
      });
    async function checkError(body: BodyInit, status: number, error: string) {
      const response = await upload(body);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
    }

    await checkError("invalid form", 400, "expected a multipart form");
    await checkError(
      new URLSearchParams({ file: "text" }),
      422,
      "no file field",
    );
    const firstText = new FormData();
    firstText.append("file", "text");
    firstText.append("file", new File([fixtureGif], "fixture.gif"));
    await checkError(firstText, 422, "no file field");
    await checkError(imageForm(new Uint8Array()), 422, "file is empty");
    await checkError(
      imageForm(new Uint8Array(maxBytes + 1)),
      413,
      "image must be under 10 MB",
    );
    await checkError(
      imageForm(new TextEncoder().encode("plain text")),
      415,
      "only PNG, JPEG, WebP or GIF images",
    );
    await checkError(
      imageForm(Buffer.from("89504e470d0a1a0a", "hex")),
      422,
      "could not read that image",
    );
    const overPixels = bmp(1, 1);
    overPixels.writeInt32LE(10000, 18);
    overPixels.writeInt32LE(5000, 22);
    await checkError(
      imageForm(overPixels),
      422,
      "image resolution is too large",
    );
    assert.deepEqual(await readdir(uploads), ["fixture.gif"]);

    async function save(bytes: Uint8Array<ArrayBuffer>, ext: string) {
      const response = await upload(imageForm(bytes));
      assert.equal(response.status, 201, await response.clone().text());
      const saved = await snapshot(response);
      assert.match(
        saved.body.url,
        new RegExp(`^/uploads/[\\da-f-]{36}\\.${ext}$`),
      );
      return saved;
    }

    const saved = await save(fixtureGif, "gif");
    const gifUrl = saved.body.url;
    uploadedGif = gifUrl;
    assert.deepEqual(
      { ...saved, body: { ...saved.body, url: "<upload_url>" } },
      contract.rest["GIF upload"],
    );
    assert.deepEqual(
      await snapshot(await request(gifUrl)),
      contract.rest["get new upload"],
    );

    const frames = fixtureGif.subarray(19, -1);
    const animated = Buffer.concat([
      fixtureGif.subarray(0, 19),
      frames,
      frames,
      Buffer.from([0x3b]),
    ]);
    const exactSizeGif = Buffer.alloc(maxBytes);
    animated.copy(exactSizeGif);
    const parallel = await Promise.all([
      save(animated, "gif"),
      save(exactSizeGif, "gif"),
      save(bmp(2200, 1200), "webp"),
      save(bmp(40, 30), "webp"),
    ]);
    assert.equal(
      new Set(parallel.map(({ body }) => body.url)).size,
      parallel.length,
    );
    for (const [result, expected] of [
      [parallel[0], animated],
      [parallel[1], exactSizeGif],
    ] as const) {
      const file = await request(result.body.url);
      assert.equal(file.status, 200);
      assert.equal(file.headers.get("content-type"), "image/gif");
      assert.equal(result.body.bytes, expected.length);
      assert.deepEqual(Buffer.from(await file.bytes()), expected);
    }
    for (const [result, width, height] of [
      [parallel[2], 1600, 873],
      [parallel[3], 40, 30],
    ] as const) {
      const file = await request(result.body.url);
      assert.equal(file.status, 200);
      assert.equal(file.headers.get("content-type"), "image/webp");
      const bytes = Buffer.from(await file.bytes());
      assert.equal(result.body.bytes, bytes.length);
      assert.equal(bytes.subarray(12, 16).toString(), "VP8 ");
      assert.deepEqual(
        [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff],
        [width, height],
      );
    }
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
      "base64",
    );
    const compact = await save(png, "png");
    assert.deepEqual(
      await readFile(join(uploads, compact.body.url.split("/").at(-1))),
      Buffer.from(png),
    );
  });

  process.env.WEB_DIST = join(temp, "missing");
  await withRustServer(databasePath, secret, async (base) => {
    assert.equal((await fetch(base + "/")).status, 404);
    const restored = await fetch(base + "/uploads/fixture.gif");
    assert.deepEqual(
      await snapshot(restored, true),
      contract.rest["legacy upload"],
    );
    assert(uploadedGif);
    assert.deepEqual(
      await snapshot(await fetch(base + uploadedGif)),
      contract.rest["get new upload"],
    );
  });
  console.log("Rust media and static contract verified.");
} finally {
  await rm(temp, { recursive: true, force: true });
}
