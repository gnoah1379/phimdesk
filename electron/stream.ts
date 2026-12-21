import { createServer } from "node:http";
import { createDecipheriv, createHash, createHmac, randomUUID } from "node:crypto";
import type { Session } from "electron";

const SOURCE_ORIGIN = "https://phim.nguonc.com";
const APPLE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const BOOTSTRAP_AAD_PREFIX = "stream-bootstrap-v1\n";

/** Các host playlist/segment và Referer bắt buộc của từng host. */
const streamHosts = new Map<string, string>();
/** API bootstrap cần giữ Origin và User-Agent mặc định của Chromium. */
const bootstrapRequests = new Map<
  string,
  { origin: string; referer: string; userAgent: string }
>();
const localManifests = new Map<string, { body: string; expiresAt: number }>();

const MANIFEST_TTL_MS = 30 * 60 * 1000;
const MAX_LOCAL_MANIFESTS = 24;
let manifestServer: ReturnType<typeof createServer> | undefined;
let manifestServerUrl: Promise<string> | undefined;

export function installStreamHeaderRules(session: Session) {
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    const bootstrap = bootstrapRequests.get(details.url);
    if (bootstrap) {
      const headers = { ...details.requestHeaders };
      setHeader(headers, "Origin", bootstrap.origin);
      setHeader(headers, "Referer", bootstrap.referer);
      setHeader(headers, "User-Agent", bootstrap.userAgent);
      return callback({ requestHeaders: headers });
    }

    const referer = refererFor(details.url);
    if (!referer) return callback({ requestHeaders: details.requestHeaders });

    const headers = { ...details.requestHeaders };
    setHeader(headers, "User-Agent", APPLE_UA);
    setHeader(headers, "Referer", referer);

    // Same-origin bootstrap POSTs require Origin. Remove it from cross-origin
    // playlist/segment requests, where it can trigger the CDN's hotlink rules.
    const target = new URL(details.url);
    const origin = getHeader(headers, "Origin");
    if (origin && origin !== target.origin) deleteHeader(headers, "Origin");

    callback({ requestHeaders: headers });
  });

  session.webRequest.onHeadersReceived((details, callback) => {
    if (!refererFor(details.url)) return callback({ responseHeaders: details.responseHeaders });

    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "access-control-allow-origin") delete headers[key];
    }
    headers["Access-Control-Allow-Origin"] = ["*"];
    callback({ responseHeaders: headers });
  });
}

function setHeader(headers: Record<string, string | string[]>, name: string, value: string) {
  deleteHeader(headers, name);
  headers[name] = value;
}

function getHeader(headers: Record<string, string | string[]>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  const value = key ? headers[key] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

function deleteHeader(headers: Record<string, string | string[]>, name: string) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
  }
}

function refererFor(rawUrl: string): string | undefined {
  try {
    return streamHosts.get(new URL(rawUrl).hostname);
  } catch {
    return undefined;
  }
}

function registerStreamUrl(rawUrl: string, referer: string) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "http:" || url.protocol === "https:") {
      streamHosts.set(url.hostname, referer);
    }
  } catch {
    /* Ignore non-URL values in a manifest. */
  }
}

async function fetchResponse(
  session: Session,
  url: string,
  referer: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (referer) headers.set("Referer", referer);
  if (!headers.has("User-Agent") && init.method !== "POST") headers.set("User-Agent", APPLE_UA);

  const res = await session.fetch(url, {
    credentials: "include",
    ...init,
    headers,
  });
  if (!res.ok) {
    const host = new URL(url).hostname;
    const cloudflare = res.headers.get("server")?.toLowerCase().includes("cloudflare");
    throw new Error(
      `nguồn trả về ${res.status} (${host}${cloudflare ? ", Cloudflare từ chối request" : ""})`,
    );
  }
  return res;
}

async function fetchText(session: Session, url: string, referer: string): Promise<string> {
  return (await fetchResponse(session, url, referer)).text();
}

function sourcePageUrl(raw: string | undefined): string {
  try {
    const url = new URL(raw ?? SOURCE_ORIGIN);
    if (url.origin === SOURCE_ORIGIN) return url.toString();
  } catch {
    /* Fall through to the public site origin. */
  }
  return `${SOURCE_ORIGIN}/`;
}

function bootstrapScript(html: string): Record<string, unknown> | undefined {
  const match = html.match(
    /<script\b(?=[^>]*\bid=["']stream-bootstrap["'])[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!match) return undefined;
  const value: unknown = JSON.parse(match[1]);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("dữ liệu bootstrap của nguồn không hợp lệ");
  }
  return value as Record<string, unknown>;
}

function decodeBootstrap(
  envelope: Record<string, unknown>,
  apiHref: string,
): Record<string, unknown> {
  if (envelope.format !== "aesgcm-v1") return envelope;

  const ivHex = typeof envelope.iv === "string" ? envelope.iv : "";
  const encoded = typeof envelope.data === "string" ? envelope.data : "";
  if (!/^[0-9a-f]{24}$/i.test(ivHex) || !encoded) {
    throw new Error("dữ liệu bootstrap mã hóa không hợp lệ");
  }

  const aad = Buffer.from(`${BOOTSTRAP_AAD_PREFIX}${apiHref}`, "utf8");
  const key = createHash("sha256").update(aad).digest();
  const ciphertext = Buffer.from(encoded, "base64");
  if (ciphertext.length < 16) throw new Error("dữ liệu bootstrap bị thiếu");

  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAAD(aad);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plaintext = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]).toString("utf8");
  const value: unknown = JSON.parse(plaintext);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("dữ liệu bootstrap đã giải mã không hợp lệ");
  }
  return value as Record<string, unknown>;
}

function decryptPlaylist(encrypted: string, videoHash: string): string {
  const lines = encrypted.trim().split(/\r?\n/);
  const ivHex = lines
    .filter((line) => line.includes("#ENC-AESGCM"))
    .map((line) => line.match(/\biv=([0-9a-f]+)\b/i)?.[1])
    .find(Boolean);
  const encoded = lines.find((line) => line.trim() && !line.trim().startsWith("#"))?.trim();
  if (!ivHex || !encoded || !videoHash) {
    throw new Error("playlist mã hóa không đầy đủ");
  }

  const key = createHmac("sha256", "stream-derive-v1").update(videoHash, "utf8").digest();
  const ciphertext = Buffer.from(encoded, "base64");
  if (ciphertext.length < 16) throw new Error("playlist mã hóa bị thiếu");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]).toString("utf8");
}

async function resolveBootstrap(
  session: Session,
  embed: URL,
  parentReferer: string,
  metadata: Record<string, unknown>,
): Promise<{ playlistUrl: string; playlist: string; videoHash: string }> {
  if (typeof metadata.api !== "string") throw new Error("nguồn thiếu địa chỉ bootstrap");
  const apiHref = metadata.api;
  const apiUrl = new URL(apiHref, embed);
  if (apiUrl.protocol !== "https:" || apiUrl.origin !== embed.origin) {
    throw new Error("địa chỉ bootstrap không cùng host embed");
  }

  const origin = embed.origin;
  const frameOrigin = new URL(parentReferer).origin;
  const body = JSON.stringify({
    action: "bootstrap",
    referrer: parentReferer.slice(0, 4096),
    frame_origins: [frameOrigin],
    request_grant: true,
    playlist_format: "aesgcm-v2",
    pretty_url: true,
    path_chunks: true,
    bootstrap_format: "aesgcm-v1",
  });

  const chromiumUserAgent = session.getUserAgent().replace(/\sElectron\/\S+/g, "");
  bootstrapRequests.set(apiUrl.toString(), {
    origin,
    referer: embed.toString(),
    userAgent: chromiumUserAgent,
  });
  let response: Response;
  try {
    response = await fetchResponse(session, apiUrl.toString(), embed.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body,
    });
  } finally {
    bootstrapRequests.delete(apiUrl.toString());
  }

  const envelope: unknown = await response.json();
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("nguồn trả dữ liệu bootstrap không hợp lệ");
  }
  const opened = decodeBootstrap(envelope as Record<string, unknown>, apiHref);
  const preissued = opened.preissued;
  if (!preissued || typeof preissued !== "object" || Array.isArray(preissued)) {
    if (opened.turnstileEnabled) throw new Error("nguồn yêu cầu xác minh Turnstile");
    throw new Error("nguồn không cấp playlist cho tập này");
  }

  const playlistPath = (preissued as Record<string, unknown>).playlist;
  if (typeof playlistPath !== "string") throw new Error("bootstrap không trả playlist");
  const playlistUrl = new URL(playlistPath, embed);
  if (playlistUrl.origin !== embed.origin) throw new Error("playlist nằm ngoài host embed");

  const playlist = await fetchText(session, playlistUrl.toString(), `${embed.origin}/`);
  const videoHash = typeof opened.video === "string" ? opened.video : "";
  return { playlistUrl: playlistUrl.toString(), playlist, videoHash };
}

function playlistFromLegacyHtml(html: string, embed: URL): { url: string; videoHash: string } | undefined {
  const obfuscated = html.match(/data-obf\s*=\s*["']([A-Za-z0-9+/=]+)["']/)?.[1];
  if (obfuscated) {
    const decoded: unknown = JSON.parse(Buffer.from(obfuscated, "base64").toString("utf8"));
    if (decoded && typeof decoded === "object") {
      const data = decoded as Record<string, unknown>;
      if (typeof data.sUb === "string") {
        const path = data.sUb.replace(/^\/+/, "");
        const url = new URL(`/${path}`, embed);
        if (!/\.m3u8(?:$|\?)/i.test(url.toString())) url.pathname += ".m3u8";
        return { url: url.toString(), videoHash: typeof data.hD === "string" ? data.hD : "" };
      }
    }
  }

  const direct = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/i)?.[0];
  return direct ? { url: direct.replace(/&amp;/g, "&"), videoHash: "" } : undefined;
}

function absolutizePlaylistUris(playlist: string, playlistUrl: string, referer: string): string {
  const base = new URL(playlistUrl);
  const absolute = (raw: string) => {
    try {
      const url = new URL(raw, base);
      registerStreamUrl(url.toString(), referer);
      return url.toString();
    } catch {
      return raw;
    }
  };

  registerStreamUrl(playlistUrl, referer);
  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/\bURI=(["'])(.*?)\1/g, (_match, quote: string, uri: string) => {
          return `URI=${quote}${absolute(uri)}${quote}`;
        });
      }
      const leading = line.match(/^\s*/)?.[0] ?? "";
      const trailing = line.match(/\s*$/)?.[0] ?? "";
      return `${leading}${absolute(trimmed)}${trailing}`;
    })
    .join("\n");
}

function ensureManifestServer(): Promise<string> {
  if (manifestServerUrl) return manifestServerUrl;

  manifestServerUrl = new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Range, Content-Type");
      response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      response.setHeader("Cache-Control", "no-store");

      if (request.method === "OPTIONS") {
        response.writeHead(204).end();
        return;
      }
      if (request.method !== "GET") {
        response.writeHead(405).end();
        return;
      }

      const id = new URL(request.url ?? "/", "http://127.0.0.1").pathname.match(
        /^\/([0-9a-f-]+)\.m3u8$/i,
      )?.[1];
      const now = Date.now();
      for (const [key, value] of localManifests) {
        if (value.expiresAt <= now) localManifests.delete(key);
      }
      const manifest = id ? localManifests.get(id) : undefined;
      if (!manifest) {
        response.writeHead(404).end();
        return;
      }

      response.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8" });
      response.end(manifest.body);
    });

    manifestServer = server;
    server.once("error", (error) => {
      manifestServerUrl = undefined;
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        manifestServerUrl = undefined;
        reject(new Error("không khởi động được máy chủ playlist nội bộ"));
        return;
      }
      server.unref();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });

  return manifestServerUrl;
}

async function serveLocalPlaylist(playlist: string, playlistUrl: string, referer: string) {
  const body = absolutizePlaylistUris(playlist, playlistUrl, referer);
  const id = randomUUID();
  localManifests.set(id, { body, expiresAt: Date.now() + MANIFEST_TTL_MS });
  while (localManifests.size > MAX_LOCAL_MANIFESTS) {
    const oldest = localManifests.keys().next().value;
    if (!oldest) break;
    localManifests.delete(oldest);
  }
  return `${await ensureManifestServer()}/${id}.m3u8`;
}

const LEADING_SEGMENT_PROBES = 5;

/**
 * Một số CDN chặn cứng đoạn đầu tiên của playlist (Cloudflare trả 403 cho
 * streamaaa0000 dù header đúng, các đoạn sau vẫn tải được). Video.js thử lại
 * đoạn đó mãi nên trình phát quay vòng ở giây 0. Thử trước vài đoạn đầu và bỏ
 * những đoạn bị chặn; phim chỉ mất vài giây đầu thay vì không phát được.
 */
async function dropBlockedLeadingSegments(
  session: Session,
  playlist: string,
  playlistUrl: string,
  referer: string,
): Promise<string> {
  // Playlist gốc (master) chỉ trỏ tới playlist con, không có segment để thử.
  if (playlist.includes("#EXT-X-STREAM-INF")) return playlist;

  const lines = playlist.split(/\r?\n/);
  const segmentLines: number[] = [];
  for (let i = 0; i < lines.length && segmentLines.length < LEADING_SEGMENT_PROBES; i++) {
    const trimmed = lines[i].trim();
    if (trimmed && !trimmed.startsWith("#")) segmentLines.push(i);
  }

  let blocked = 0;
  for (const index of segmentLines) {
    const url = new URL(lines[index].trim(), playlistUrl).toString();
    registerStreamUrl(url, referer);
    const status = await probeSegment(session, url, referer);
    if (status !== 403) break;
    blocked++;
  }
  // Không bị chặn, hoặc chặn hết các đoạn đã thử (lỗi khác, để trình phát báo).
  if (blocked === 0 || blocked === segmentLines.length) return playlist;

  const removed = new Set<number>();
  for (const index of segmentLines.slice(0, blocked)) {
    removed.add(index);
    // Bỏ cả các tag mô tả riêng đoạn đó; giữ tag áp dụng cho các đoạn sau (KEY, MAP...).
    for (let i = index - 1; i >= 0; i--) {
      const tag = lines[i].trim();
      if (/^#EXT(INF|-X-BYTERANGE|-X-PROGRAM-DATE-TIME|-X-DISCONTINUITY)\b/.test(tag)) removed.add(i);
      else if (tag.startsWith("#")) continue;
      else break;
    }
  }

  return lines
    .filter((_, i) => !removed.has(i))
    .map((line) =>
      // Giữ đúng số thứ tự đoạn: IV mặc định của AES-128 tính theo số này.
      line.replace(/^(#EXT-X-MEDIA-SEQUENCE:)(\d+)/, (_m, tag: string, seq: string) => `${tag}${Number(seq) + blocked}`),
    )
    .join("\n");
}

async function probeSegment(session: Session, url: string, referer: string): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await session.fetch(url, {
      headers: { Range: "bytes=0-1023", Referer: referer, "User-Agent": APPLE_UA },
      signal: controller.signal,
    });
    await res.body?.cancel();
    return res.status;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve legacy embeds and the current AES-GCM bootstrap player flow. */
export async function resolveStream(
  embedUrl: string,
  session: Session,
  rawSourcePageUrl?: string,
): Promise<string> {
  const embed = new URL(embedUrl);
  if (embed.protocol !== "https:") throw new Error("địa chỉ embed không an toàn");
  const sourcePage = sourcePageUrl(rawSourcePageUrl);
  // Cross-origin Referer headers must contain only the source origin under
  // Chromium's referrer policy. Keep the full page URL in the bootstrap body.
  const sourceReferer = `${SOURCE_ORIGIN}/`;
  const mediaReferer = `${embed.origin}/`;

  let playlistUrl: string;
  let playlist: string | undefined;
  let videoHash = "";
  let encrypted = false;

  if (/\.m3u8$/i.test(embed.pathname)) {
    playlistUrl = embed.toString();
  } else {
    const html = await fetchText(session, embed.toString(), sourceReferer);
    const bootstrap = bootstrapScript(html);
    if (bootstrap) {
      const resolved = await resolveBootstrap(session, embed, sourcePage, bootstrap);
      playlistUrl = resolved.playlistUrl;
      playlist = resolved.playlist;
      videoHash = resolved.videoHash;
    } else {
      const legacy = playlistFromLegacyHtml(html, embed);
      if (!legacy) {
        if (/cloudflare|attention required|you are unable to access/i.test(html)) {
          throw new Error(`Cloudflare chặn trang embed (${embed.hostname})`);
        }
        throw new Error(`không tìm thấy định dạng luồng phát của ${embed.hostname}`);
      }
      playlistUrl = legacy.url;
      videoHash = legacy.videoHash;
    }
  }

  registerStreamUrl(embed.toString(), mediaReferer);
  if (!playlist) playlist = await fetchText(session, playlistUrl, mediaReferer);
  if (playlist.includes("#ENC-AESGCM")) {
    playlist = decryptPlaylist(playlist, videoHash);
    encrypted = true;
  }
  if (!playlist.trimStart().startsWith("#EXTM3U")) {
    throw new Error("nguồn không trả về playlist HLS hợp lệ");
  }

  const trimmed = await dropBlockedLeadingSegments(session, playlist, playlistUrl, mediaReferer);
  if (encrypted || trimmed !== playlist) {
    return serveLocalPlaylist(trimmed, playlistUrl, mediaReferer);
  }

  // Prime the host map for the playlist URL itself and any URI that appears
  // directly in it before Video.js starts loading the manifest.
  absolutizePlaylistUris(playlist, playlistUrl, mediaReferer);
  return playlistUrl;
}
