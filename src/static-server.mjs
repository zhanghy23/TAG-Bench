import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav"
};

export async function startStaticServer(rootPath, port = 0) {
  const root = resolve(rootPath);
  await stat(root);
  const server = createServer(async (req, res) => {
    try {
      const rawUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = decodeURIComponent(rawUrl.pathname);
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const file = resolve(root, rel);
      if (file !== root && !file.startsWith(`${root}/`)) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      const metadata = await stat(file);
      if (metadata.isDirectory()) {
        res.writeHead(301, { Location: `${pathname.replace(/\/$/, "")}/index.html` });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": MIME[extname(file).toLowerCase()] || "application/octet-stream"
      });
      createReadStream(file).pipe(res);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  console.log(`[server] http://127.0.0.1:${actualPort}/ -> ${root}`);
  return {
    server,
    origin: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    root
  };
}

export function closeStaticServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}
