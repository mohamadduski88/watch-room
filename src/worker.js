// Watch Room — synced watch-party rooms + Stremio companion addon.
// One Cloudflare Worker. Each room is a Durable Object holding the host's
// playback state and broadcasting it to guests over WebSocket.
//
// Honest limit: Stremio addons cannot remote-control the Stremio player.
// The addon protocol's `player` resource only *receives* play/pause/stop
// events from the client and the response is ignored. So:
//   - Web room guests: full sync (host play/pause/seek controls everyone).
//   - Stremio guests: the addon hands them the host's stream to play right
//     away, but pause/seek cannot be pushed into their Stremio player.
//   - Stremio host: if the host installs the private host addon, Stremio
//     reports their play/pause/seek to the room, and web guests follow.

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;

function randomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function randomKey() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? h + ":" : "") + mm + ":" + String(s).padStart(2, "0");
}

function currentPosition(room, now = Date.now()) {
  if (!room.playing) return room.position;
  return room.position + (now - room.updatedAt) / 1000;
}

function publicState(room) {
  const now = Date.now();
  return {
    code: room.code,
    title: room.title,
    url: room.url,
    playing: room.playing,
    position: currentPosition(room, now),
    sampledAt: now,
    serverTime: now,
    nowPlayingId: room.nowPlayingId || null,
  };
}

function validVideoUrl(url) {
  if (typeof url !== "string" || url.length > 2048) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Room Durable Object
// ---------------------------------------------------------------------------
export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.room = null;
  }

  async load() {
    if (!this.room) this.room = (await this.state.storage.get("room")) || null;
    return this.room;
  }

  async save() {
    await this.state.storage.put("room", this.room);
    await this.state.storage.setAlarm(Date.now() + ROOM_TTL_MS);
  }

  async alarm() {
    // Room idle for a day: wipe it.
    this.room = null;
    await this.state.storage.deleteAll();
    for (const ws of this.state.getWebSockets()) {
      try { ws.close(1000, "room expired"); } catch {}
    }
  }

  broadcast(message) {
    const text = JSON.stringify(message);
    for (const ws of this.state.getWebSockets()) {
      try { ws.send(text); } catch {}
    }
  }

  broadcastState() {
    this.broadcast({
      type: "state",
      state: publicState(this.room),
      guests: this.state.getWebSockets().length,
    });
  }

  async checkHost(key) {
    if (!key || !this.room) return false;
    return (await sha256(key)) === this.room.hostKeyHash;
  }

  async applyHostState(patch) {
    const now = Date.now();
    if (typeof patch.playing === "boolean") this.room.playing = patch.playing;
    if (Number.isFinite(patch.position)) {
      this.room.position = Math.max(0, patch.position);
      this.room.updatedAt = now;
    } else if (typeof patch.playing === "boolean") {
      // Play/pause without a position: freeze/advance from where we were.
      this.room.position = currentPosition(this.room, now);
      this.room.updatedAt = now;
    }
    if (typeof patch.title === "string" && patch.title.trim()) {
      this.room.title = patch.title.trim().slice(0, 200);
    }
    if (patch.url !== undefined) {
      if (patch.url === "" || validVideoUrl(patch.url)) {
        this.room.url = patch.url;
        this.room.position = 0;
        this.room.updatedAt = now;
      }
    }
    if (patch.nowPlayingId !== undefined) this.room.nowPlayingId = patch.nowPlayingId;
    this.room.lastActive = now;
    await this.save();
    this.broadcastState();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    await this.load();

    // Per-device cache for auto-created rooms (Android create flow).
    if (path === "/device-cache") {
      if (request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (body) await this.state.storage.put("deviceCache", body);
        return json({ ok: true });
      }
      const cached = await this.state.storage.get("deviceCache");
      if (!cached) return json({ error: "empty" }, 404);
      return json(cached);
    }

    if (path === "/init" && request.method === "POST") {
      if (this.room) return json({ error: "code taken" }, 409);
      const body = await request.json().catch(() => ({}));
      this.room = {
        code: body.code,
        title: (body.title || "Watch Room").toString().slice(0, 200),
        url: validVideoUrl(body.url) ? body.url : "",
        playing: false,
        position: 0,
        updatedAt: Date.now(),
        nowPlayingId: null,
        hostKeyHash: await sha256(body.hostKey || ""),
        createdAt: Date.now(),
        lastActive: Date.now(),
      };
      await this.save();
      return json({ ok: true, state: publicState(this.room) });
    }

    if (!this.room) return json({ error: "room not found" }, 404);

    if (path === "/state") {
      return json({ state: publicState(this.room), guests: this.state.getWebSockets().length });
    }

    if (path === "/host-state" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!(await this.checkHost(body.hostKey))) return json({ error: "bad host key" }, 403);
      await this.applyHostState(body);
      return json({ ok: true, state: publicState(this.room) });
    }

    if (path === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return json({ error: "expected websocket" }, 426);
      }
      const role = url.searchParams.get("role") === "host" ? "host" : "guest";
      if (role === "host" && !(await this.checkHost(url.searchParams.get("key")))) {
        return json({ error: "bad host key" }, 403);
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ role });
      pair[1].send(JSON.stringify({
        type: "state",
        state: publicState(this.room),
        guests: this.state.getWebSockets().length,
        you: role,
      }));
      this.broadcast({ type: "presence", guests: this.state.getWebSockets().length });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    return json({ error: "not found" }, 404);
  }

  async webSocketMessage(ws, message) {
    await this.load();
    if (!this.room) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const { role } = ws.deserializeAttachment() || {};
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", serverTime: Date.now() }));
      return;
    }
    if (msg.type === "sync-request") {
      ws.send(JSON.stringify({
        type: "state",
        state: publicState(this.room),
        guests: this.state.getWebSockets().length,
      }));
      return;
    }
    if (msg.type === "host-state" && role === "host") {
      await this.applyHostState(msg);
    }
    if (msg.type === "signal") {
      // WebRTC screen-share signaling: relay to everyone else in the room.
      const out = JSON.stringify({ type: "signal", from: role, data: msg.data });
      for (const sock of this.state.getWebSockets()) {
        if (sock !== ws) { try { sock.send(out); } catch {} }
      }
    }
  }

  async webSocketClose() {
    this.broadcast({ type: "presence", guests: this.state.getWebSockets().length });
  }

  async webSocketError() {
    this.broadcast({ type: "presence", guests: this.state.getWebSockets().length });
  }
}

// ---------------------------------------------------------------------------
// Worker routes
// ---------------------------------------------------------------------------
function roomStub(env, code) {
  return env.ROOMS.get(env.ROOMS.idFromName(code));
}

async function createRoom(env, origin, title, videoUrl) {
  const hostKey = randomKey();
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = randomCode();
    const res = await roomStub(env, code).fetch("https://room/init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, title: title || "Watch Room " + code, url: videoUrl || "", hostKey }),
    });
    if (res.ok) {
      return {
        code,
        hostKey,
        roomUrl: origin + "/?room=" + code,
        stremioManifest: origin + "/room/" + code + "/manifest.json",
        hostStremioManifest: origin + "/host/" + code + "/" + hostKey + "/manifest.json",
      };
    }
  }
  return null;
}

async function getRoomState(env, code) {
  const res = await roomStub(env, code).fetch("https://room/state");
  if (!res.ok) return null;
  return (await res.json()).state;
}

function manifest(code, isHost) {
  const resources = [
    { name: "catalog", types: ["movie"], idPrefixes: ["watchroom:"] },
    { name: "meta", types: ["movie"], idPrefixes: ["watchroom:"] },
    // "tt" lets the room's stream appear on the actual movie/episode page
    // in Stremio when the host is watching that title (matched by ID).
    { name: "stream", types: ["movie", "series"], idPrefixes: ["watchroom:", "tt"] },
  ];
  if (isHost) {
    // Lets Stremio report the host's play/pause/seek to the room.
    resources.push({ name: "player", types: ["movie", "series"], idPrefixes: ["tt", "watchroom:"] });
  }
  return {
    id: "community.watchroom." + code.toLowerCase() + (isHost ? ".host" : ""),
    version: "1.6.2",
    name: "Watch Room " + code + (isHost ? " (Host)" : ""),
    description: isHost
      ? "Private host addon: reports your Stremio play/pause/seek to Watch Room " + code + " so web guests follow you. Do not share this install link."
      : "Join Watch Room " + code + ": play the host's stream. For pause/seek sync, use the web room link — Stremio addons cannot control another player's playback.",
    types: ["movie"],
    catalogs: [{ type: "movie", id: "watchroom", name: "Watch Room " + code }],
    resources,
    behaviorHints: { configurable: false, configurationRequired: false },
  };
}

function roomMeta(state, origin) {
  const status = state.playing
    ? "Host is playing — at " + fmtTime(state.position)
    : "Host is paused at " + fmtTime(state.position);
  return {
    id: "watchroom:" + state.code,
    type: "movie",
    name: state.title || "Watch Room " + state.code,
    poster: origin + "/img/room.png",
    background: origin + "/img/room.png",
    posterShape: "landscape",
    description:
      status + ". Playing this stream starts it in your Stremio; seek to " +
      fmtTime(state.position) + " to match the host. Pause/seek sync only works " +
      "in the web room: " + origin + "/?room=" + state.code,
    releaseInfo: "Room " + state.code,
  };
}

async function handleFetch(request, env) {
    const url = new URL(request.url);
    const origin = url.origin;
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type",
        },
      });
    }

    // --- Web app -----------------------------------------------------------
    if (parts.length === 0) {
      return new Response(PAGE, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // --- Stremio addon: install once, enter room code ----------------------
    // Install https://<worker>/manifest.json in Stremio, it opens /configure,
    // the guest types the room code, and gets their personal install link.
    if (parts[0] === "manifest.json" && parts.length === 1) {
      return json({
        id: "community.watchroom",
        version: "1.6.2",
        name: "Watch Room",
        description:
          "Watch together: a Watch Room row on your Stremio home screen with " +
          "Create a room / Enter a room code, plus a Watch Room entry on every " +
          "movie page before you press play. Pause/seek sync works in the web " +
          "room — Stremio addons cannot add buttons to the player or control " +
          "another player's playback.",
        types: ["movie", "series"],
        catalogs: [{ type: "movie", id: "watchroom-home", name: "🎬 Watch Room" }],
        resources: [
          { name: "catalog", types: ["movie"], idPrefixes: ["watchroom:"] },
          { name: "meta", types: ["movie"], idPrefixes: ["watchroom:"] },
          { name: "stream", types: ["movie", "series"], idPrefixes: ["watchroom:", "tt"] },
        ],
        behaviorHints: { configurable: true, configurationRequired: false },
      });
    }
    if (parts[0] === "configure" && parts.length === 1) {
      return new Response(CONFIGURE_PAGE, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    // Home-screen row + movie-page entries. Stremio addons cannot add real
    // buttons to the app or player; a catalog row and stream-list entries
    // are the closest surfaces the platform gives an addon.
    if (parts[0] === "img" && parts[1] && env.ASSETS) {
      return env.ASSETS.fetch(new Request(origin + "/" + parts[1]));
    }
    const homeItems = [
      {
        id: "watchroom:create", type: "movie", name: "➕ Create a room",
        poster: origin + "/img/create.png", background: origin + "/img/create.png",
        posterShape: "landscape", releaseInfo: "Watch Room",
        description: "Your random room code appears in the stream list below — share it with your friend. On Android, if tapping a stream does nothing, that's normal: just read the code. To control the room, open Addons → Watch Room → Configure.",
        links: [{ name: "➕ Create a room", category: "Watch Room", url: origin + "/" }],
        videos: [{
          id: "watchroom:create", title: "➕ Create a room — get a random code",
          streams: [{ name: "🎬 Watch Room", title: "➕ Create a room — get a random code", externalUrl: origin + "/" }],
        }],
      },
      {
        id: "watchroom:join", type: "movie", name: "🔑 Enter a room code",
        poster: origin + "/img/join.png", background: origin + "/img/join.png",
        posterShape: "landscape", releaseInfo: "Watch Room",
        description: "Enter the host's room code to join their stream in Stremio. On Android, tapping below may do nothing — instead open Addons → Watch Room → Configure and enter the code there.",
        links: [{ name: "🔑 Enter a room code", category: "Watch Room", url: origin + "/configure" }],
        videos: [{
          id: "watchroom:join", title: "🔑 Enter a room code — join the host",
          streams: [{ name: "🎬 Watch Room", title: "🔑 Enter a room code — join the host", externalUrl: origin + "/configure" }],
        }],
      },
    ];
    if (parts[0] === "catalog" && parts[1] === "movie") {
      return json({ metas: homeItems });
    }
    if (parts[0] === "meta" && parts[1] === "movie") {
      const id = (parts[2] || "").replace(/\.json$/, "");
      const item = homeItems.find((i) => i.id === id);
      if (!item) return json({ error: "not found" }, 404);
      return json({ meta: item });
    }
    if (parts[0] === "stream" && (parts[1] === "movie" || parts[1] === "series")) {
      const id = (parts[2] || "").replace(/\.json$/, "");
      const createStream = {
        name: "🎬 Watch Room",
        title: "➕ Create a room — get a random code",
        externalUrl: origin + "/",
      };
      const joinStream = {
        name: "🎬 Watch Room",
        title: "🔑 Enter a room code — join the host",
        externalUrl: origin + "/configure",
      };
      if (id === "watchroom:create") {
        // Android Stremio often does nothing when an externalUrl stream is
        // tapped, so creating must not depend on the tap: opening this page
        // creates the room and the code is shown right in the stream list.
        // Cached per device for 10 minutes so refreshes keep the same code.
        const deviceKey = await sha256(
          (request.headers.get("cf-connecting-ip") || "local") + "|" +
          (request.headers.get("user-agent") || "")
        );
        const cacheStub = roomStub(env, "device-" + deviceKey);
        let created = null;
        try {
          const hit = await cacheStub.fetch("https://room/device-cache");
          if (hit.ok) {
            const cached = await hit.json();
            if (Date.now() - (cached.cachedAt || 0) < 10 * 60 * 1000) created = cached;
          }
        } catch {}
        if (!created || !(await getRoomState(env, created.code))) {
          created = await createRoom(env, origin, "", "");
          if (created) {
            try {
              await cacheStub.fetch("https://room/device-cache", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ ...created, cachedAt: Date.now() }),
              });
            } catch {}
          }
        }
        if (!created) return json({ streams: [createStream] });
        return json({
          streams: [
            {
              name: "🎬 Watch Room",
              title: "✅ Your room code: " + created.code + "\nShare this code with your friend",
              externalUrl: created.roomUrl,
            },
            {
              name: "🎬 Watch Room",
              title: "🔑 Host key (keep private): " + created.hostKey,
              externalUrl: origin + "/configure",
            },
            createStream,
          ],
        });
      }
      if (id === "watchroom:join") return json({ streams: [joinStream] });
      if (id.startsWith("tt")) return json({ streams: [createStream, joinStream] });
      return json({ streams: [] });
    }

    // --- API ---------------------------------------------------------------
    if (parts[0] === "api" && parts[1] === "rooms" && request.method === "POST" && parts.length === 2) {
      const body = await request.json().catch(() => ({}));
      const title = (body.title || "").toString().trim().slice(0, 200);
      const videoUrl = (body.url || "").toString().trim();
      if (videoUrl && !validVideoUrl(videoUrl)) {
        return json({ error: "Video URL must be a direct http(s) link (MP4/WebM/HLS .m3u8)." }, 400);
      }
      const created = await createRoom(env, origin, title, videoUrl);
      if (!created) return json({ error: "could not allocate a room code, try again" }, 500);
      return json(created);
    }

    if (parts[0] === "api" && parts[1] === "rooms" && parts[2]) {
      const code = parts[2].toUpperCase();
      if (parts[3] === "ws") {
        return roomStub(env, code).fetch(
          "https://room/ws" + url.search,
          { headers: request.headers }
        );
      }
      if (parts.length === 3) {
        const state = await getRoomState(env, code);
        if (!state) return json({ error: "room not found" }, 404);
        return json({ state });
      }
    }

    // --- Stremio addon: guest ---------------------------------------------
    // /room/:code/manifest.json
    // /room/:code/catalog/movie/watchroom.json
    // /room/:code/meta/movie/watchroom:CODE.json
    // /room/:code/stream/movie/watchroom:CODE.json
    if (parts[0] === "room" && parts[1]) {
      const code = parts[1].toUpperCase();
      const state = await getRoomState(env, code);
      if (!state) return json({ error: "room not found" }, 404);
      if (parts[2] === "manifest.json") return json(manifest(code, false));
      if (parts[2] === "catalog") return json({ metas: [roomMeta(state, origin)] });
      if (parts[2] === "meta") return json({ meta: roomMeta(state, origin) });
      if (parts[2] === "stream") {
        // /stream/{type}/{id}.json — for a real title ID (tt…), only answer
        // when the host is actually watching that exact movie/episode.
        const requestedId = (parts[4] || "").replace(/\.json$/, "");
        if (requestedId.startsWith("tt") && state.nowPlayingId !== requestedId) {
          return json({ streams: [] });
        }
        if (!state.url) {
          return json({
            streams: [{
              name: "🎬 Watch Room " + code,
              title:
                (state.playing ? "▶ Host playing at " : "⏸ Host paused at ") +
                fmtTime(state.position) +
                " — pick your usual stream for this movie and seek there, or open the web room",
              externalUrl: origin + "/?room=" + code,
            }],
          });
        }
        return json({
          streams: [{
            name: "Watch Room " + code,
            title:
              (state.playing ? "▶ Host playing at " : "⏸ Host paused at ") +
              fmtTime(state.position) + " — seek there after starting",
            url: state.url,
          }],
        });
      }
    }

    // --- Stremio addon: host (private, key in path) ------------------------
    // /host/:code/:hostKey/manifest.json
    // /host/:code/:hostKey/player/:type/:videoId/:extra.json
    if (parts[0] === "host" && parts[1] && parts[2]) {
      const code = parts[1].toUpperCase();
      const hostKey = parts[2];
      if (parts[3] === "manifest.json") {
        const state = await getRoomState(env, code);
        if (!state) return json({ error: "room not found" }, 404);
        return json(manifest(code, true));
      }
      if (parts[3] === "catalog" || parts[3] === "meta" || parts[3] === "stream") {
        // Same answers as the guest addon, under the host path.
        const rewritten = new URL(request.url);
        rewritten.pathname = "/room/" + code + "/" + parts.slice(3).join("/");
        return handleFetch(new Request(rewritten, request), env);
      }
      if (parts[3] === "player") {
        // extraArgs look like: action=start&currentTime=12345&duration=...
        const extra = (parts[6] || "").replace(/\.json$/, "");
        const params = new URLSearchParams(extra);
        const action = params.get("action");
        const currentTimeMs = Number(params.get("currentTime"));
        const patch = { hostKey, nowPlayingId: parts[5] || null };
        if (action === "start") patch.playing = true;
        else if (action === "pause" || action === "stop") patch.playing = false;
        if (Number.isFinite(currentTimeMs)) patch.position = currentTimeMs / 1000;
        const res = await roomStub(env, code).fetch("https://room/host-state", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
        // Stremio ignores this response; answer 200 either way it can parse.
        return json({ ok: res.ok });
      }
    }

    return json({ error: "not found" }, 404);
}

export default { fetch: handleFetch };

// ---------------------------------------------------------------------------
// Stremio configure page: enter a room code, get your install link
// ---------------------------------------------------------------------------
const CONFIGURE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Watch Room — Stremio setup</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         background:#0d0f14; color:#eef1f6; }
  main { max-width: 640px; margin: 0 auto; padding: 24px 16px 48px; }
  .sub { color:#9aa6b8; line-height:1.5; }
  .card { background:#161a22; border:1px solid #262d3b; border-radius:14px; padding:18px; margin:14px 0; }
  label { display:block; font-size:13px; color:#9aa6b8; margin:12px 0 6px; }
  input { width:100%; padding:12px; border-radius:10px; border:1px solid #2c3547;
          background:#0d0f14; color:#eef1f6; font-size:16px; }
  input.code { text-transform: uppercase; letter-spacing: 4px; font-size:22px; text-align:center; }
  button, a.btn { display:inline-block; padding:12px 18px; border:0; border-radius:10px;
    background:#e50914; color:#fff; font-size:16px; font-weight:600; cursor:pointer;
    margin-top:14px; text-decoration:none; }
  a.btn.secondary, button.secondary { background:#262d3b; }
  .err { color:#ff6b6b; min-height:20px; margin-top:10px; }
  .ok { color:#4ade80; margin-top:10px; }
  .hidden { display:none !important; }
  .linkbox { display:flex; gap:8px; margin-top:8px; }
  .linkbox input { font-size:13px; }
  .linkbox button { margin-top:0; padding:10px 14px; font-size:14px; white-space:nowrap; }
</style>
</head>
<body>
<main>
  <h1>🎬 Watch Room for Stremio</h1>
  <p class="sub">Enter the room code the host gave you. You'll get your personal
  Stremio install link for that room — the host's stream shows up in Stremio,
  ready to play. For pause/seek sync, use the web room link.</p>

  <div class="card">
    <h2 style="margin:0">Create a room (host)</h2>
    <p class="sub">Press the button, get a random code, share it with your friend.</p>
    <button id="createBtn" style="width:100%;font-size:18px;padding:16px">➕ Create room — get my code</button>
    <div class="err" id="createErr"></div>
    <div id="createResult" class="hidden">
      <div style="text-align:center;color:#9aa6b8;margin-top:14px">Your room code</div>
      <div id="createdCode" style="font-size:44px;font-weight:800;letter-spacing:8px;text-align:center"></div>
      <label>Guest link (web room — full play/pause sync)</label>
      <div class="linkbox"><input id="guestLink" readonly><button class="secondary" id="guestCopyBtn">Copy</button></div>
      <div class="row">
        <a class="btn" id="hostInstallApp2" href="#">Install host addon in Stremio</a>
        <a class="btn secondary" id="enterRoomBtn" href="#">Enter room as host</a>
      </div>
      <p class="sub">Install the host addon so your Stremio play/pause drives the room. Never share the host link.</p>
    </div>
  </div>

  <div class="card">
    <h2 style="margin:0">Join a room (guest)</h2>
    <label>Room code</label>
    <input id="code" class="code" maxlength="6" placeholder="ABC123">
    <button id="checkBtn">Continue</button>
    <div class="err" id="err"></div>
    <div id="result" class="hidden">
      <div class="ok" id="found"></div>
      <div class="row">
        <a class="btn" id="installApp" href="#">Install in Stremio app</a>
        <a class="btn secondary" id="installWeb" href="#" target="_blank" rel="noopener">Install in Stremio Web</a>
      </div>
      <label>Or paste this manifest URL into Stremio's addon search bar</label>
      <div class="linkbox"><input id="manifestUrl" readonly><button class="secondary" id="copyBtn">Copy</button></div>
    </div>
  </div>

  <div class="card">
    <h2 style="margin:0">I'm the host</h2>
    <p class="sub">Install your private host addon so Stremio reports your
    play/pause/seek to the room. Never share this link.</p>
    <label>Room code</label>
    <input id="hostCode" class="code" maxlength="6" placeholder="ABC123">
    <label>Host key (shown when you created the room)</label>
    <input id="hostKey" placeholder="host key">
    <button id="hostBtn">Get host install link</button>
    <div id="hostResult" class="hidden">
      <div class="row">
        <a class="btn" id="hostInstallApp" href="#">Install host addon</a>
      </div>
      <label>Host manifest URL</label>
      <div class="linkbox"><input id="hostManifestUrl" readonly><button class="secondary" id="hostCopyBtn">Copy</button></div>
    </div>
  </div>
</main>
<script>
var $ = function (id) { return document.getElementById(id); };
function installLinks(manifestUrl) {
  return {
    app: "stremio://" + manifestUrl.replace(/^https?:\\/\\//, ""),
    web: "https://web.stremio.com/#/addons?addon=" + encodeURIComponent(manifestUrl)
  };
}
$("createBtn").addEventListener("click", function () {
  $("createErr").textContent = "";
  fetch("/api/rooms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "", url: "" })
  }).then(function (r) { return r.json(); }).then(function (d) {
    if (!d.code) throw new Error("failed");
    localStorage.setItem("watchroom-host-" + d.code, d.hostKey);
    $("createdCode").textContent = d.code;
    $("guestLink").value = d.roomUrl;
    $("hostInstallApp2").href = installLinks(d.hostStremioManifest).app;
    $("enterRoomBtn").href = d.roomUrl;
    $("createResult").classList.remove("hidden");
  }).catch(function () { $("createErr").textContent = "Could not create room — try again."; });
});
$("guestCopyBtn").addEventListener("click", function () { copyFrom("guestLink", this); });
$("checkBtn").addEventListener("click", function () {
  var code = $("code").value.trim().toUpperCase();
  $("err").textContent = "";
  $("result").classList.add("hidden");
  if (code.length !== 6) { $("err").textContent = "Enter the 6-character room code."; return; }
  fetch("/api/rooms/" + code).then(function (r) {
    if (!r.ok) throw new Error("not found");
    return r.json();
  }).then(function (data) {
    var manifestUrl = location.origin + "/room/" + code + "/manifest.json";
    var links = installLinks(manifestUrl);
    $("found").textContent = "✓ Room found: " + (data.state.title || code) +
      (data.state.playing ? " — host is playing now" : " — host is paused");
    $("installApp").href = links.app;
    $("installWeb").href = links.web;
    $("manifestUrl").value = manifestUrl;
    $("result").classList.remove("hidden");
  }).catch(function () {
    $("err").textContent = "Room not found. Check the code — rooms expire after a day idle.";
  });
});
$("hostBtn").addEventListener("click", function () {
  var code = $("hostCode").value.trim().toUpperCase();
  var key = $("hostKey").value.trim();
  if (code.length !== 6 || !key) return;
  var manifestUrl = location.origin + "/host/" + code + "/" + key + "/manifest.json";
  $("hostInstallApp").href = installLinks(manifestUrl).app;
  $("hostManifestUrl").value = manifestUrl;
  $("hostResult").classList.remove("hidden");
});
function copyFrom(id, btn) {
  var input = $(id);
  input.select();
  if (navigator.clipboard) navigator.clipboard.writeText(input.value);
  btn.textContent = "Copied ✓";
  setTimeout(function () { btn.textContent = "Copy"; }, 1500);
}
$("copyBtn").addEventListener("click", function () { copyFrom("manifestUrl", this); });
$("hostCopyBtn").addEventListener("click", function () { copyFrom("hostManifestUrl", this); });
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Web page (single file, no build step)
// ---------------------------------------------------------------------------
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Watch Room</title>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"></script>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         background:#0d0f14; color:#eef1f6; }
  main { max-width: 880px; margin: 0 auto; padding: 20px 16px 48px; }
  h1 { font-size: 28px; margin: 8px 0 4px; }
  .sub { color:#9aa6b8; margin: 0 0 20px; line-height:1.45; }
  .card { background:#161a22; border:1px solid #262d3b; border-radius:14px; padding:18px; margin:14px 0; }
  label { display:block; font-size:13px; color:#9aa6b8; margin:12px 0 6px; }
  input { width:100%; padding:12px; border-radius:10px; border:1px solid #2c3547;
          background:#0d0f14; color:#eef1f6; font-size:16px; }
  input.code { text-transform: uppercase; letter-spacing: 4px; font-size:22px; text-align:center; }
  button { padding:12px 18px; border:0; border-radius:10px; background:var(--accent,#e50914); color:#fff;
           font-size:16px; font-weight:600; cursor:pointer; margin-top:14px; }
  button.secondary { background:#262d3b; }
  button:disabled { opacity:.5; cursor:default; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .bigcode { font-size:44px; font-weight:800; letter-spacing:8px; text-align:center; margin:6px 0; }
  .linkbox { display:flex; gap:8px; margin-top:8px; }
  .linkbox input { font-size:13px; }
  .linkbox button { margin-top:0; padding:10px 14px; font-size:14px; white-space:nowrap; }
  .warn { color:#ffb020; font-size:13px; line-height:1.45; }
  .err { color:#ff6b6b; min-height:20px; margin-top:10px; }
  video { width:100%; background:#000; border-radius:12px; aspect-ratio:16/9; }
  .statusbar { display:flex; gap:14px; flex-wrap:wrap; color:#9aa6b8; font-size:14px; margin:10px 2px; }
  .statusbar b { color:#eef1f6; }
  .hidden { display:none !important; }
  #tapOverlay { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
                background:rgba(0,0,0,.55); border-radius:12px; font-size:20px; font-weight:700; cursor:pointer; }
  .videowrap { position:relative; }
</style>
</head>
<body>
<main>
  <h1>🎬 Watch Room</h1>
  <p class="sub">Watch together, simple: <b>1)</b> create a room <b>2)</b> send the code to your friend
  <b>3)</b> press <b>Share my screen</b> and play your movie in Stremio — your friend sees your screen, live.</p>

  <section id="home">
    <div class="card">
      <h2 style="margin:0">🎬 Pick a movie</h2>
      <p class="sub" style="margin:8px 0 0">Tap a poster — a room is created for that movie instantly.
      Then share your screen and play it in Stremio.</p>
      <input id="movieSearch" placeholder="Search movies… e.g. Interstellar" style="margin-top:12px">
      <div id="movieGrid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(105px,1fr));gap:12px;margin-top:14px"></div>
      <div class="err" id="movieErr"></div>
      <div style="margin-top:10px;color:#9aa6b8;font-size:13px">Theme:
        <button class="secondary themeDot" data-theme="#e50914" style="background:#e50914;width:26px;height:26px;border-radius:50%;padding:0;margin:0 2px"></button>
        <button class="secondary themeDot" data-theme="#7c3aed" style="background:#7c3aed;width:26px;height:26px;border-radius:50%;padding:0;margin:0 2px"></button>
        <button class="secondary themeDot" data-theme="#0ea5e9" style="background:#0ea5e9;width:26px;height:26px;border-radius:50%;padding:0;margin:0 2px"></button>
        <button class="secondary themeDot" data-theme="#16a34a" style="background:#16a34a;width:26px;height:26px;border-radius:50%;padding:0;margin:0 2px"></button>
      </div>
    </div>
    <div class="card">
      <h2 style="margin:0">Create a room (host)</h2>
      <p class="sub" style="margin:8px 0 0">Just press the button — you get a random code.
      Title and video link are <b>optional</b>.</p>
      <button id="createBtn" style="width:100%;font-size:18px;padding:16px">➕ Create room — get my code</button>
      <label>Movie / video title (optional)</label>
      <input id="createTitle" placeholder="e.g. Big Buck Bunny">
      <label>Direct video URL (optional — MP4/WebM/HLS link if you have one)</label>
      <input id="createUrl" placeholder="Leave empty if you don't have one">
      <div class="err" id="createErr"></div>
    </div>
    <div class="card">
      <h2 style="margin:0">Join a room (guest)</h2>
      <label>Room code</label>
      <input id="joinCode" class="code" maxlength="6" placeholder="ABC123">
      <button id="joinBtn">Join room</button>
      <div class="err" id="joinErr"></div>
    </div>
  </section>

  <section id="created" class="hidden">
    <div class="card">
      <div style="text-align:center;color:#9aa6b8">Send this code to your friend</div>
      <div class="bigcode" id="createdCode"></div>
      <label>Or send this link — it opens the room for them</label>
      <div class="linkbox"><input id="guestLink" readonly><button class="secondary" data-copy="guestLink">Copy</button></div>
      <button id="enterHostBtn" style="width:100%;font-size:18px;padding:16px">Enter room &amp; share my screen →</button>
      <details style="margin-top:16px">
        <summary style="color:#9aa6b8;cursor:pointer">Advanced: Stremio addon links (optional)</summary>
        <label>Guest Stremio addon</label>
        <div class="linkbox"><input id="guestAddon" readonly><button class="secondary" data-copy="guestAddon">Copy</button></div>
        <label>Your private host Stremio addon — never share this one</label>
        <div class="linkbox"><input id="hostAddon" readonly><button class="secondary" data-copy="hostAddon">Copy</button></div>
        <div class="row">
          <a id="hostInstallBtn" href="#" style="display:inline-block;padding:12px 18px;border-radius:10px;background:#262d3b;color:#fff;font-weight:600;text-decoration:none;margin-top:14px">Install host addon in Stremio</a>
        </div>
      </details>
    </div>
  </section>

  <section id="room" class="hidden">
    <div class="card">
      <h2 id="roomTitle" style="margin:0 0 10px"></h2>
      <div class="videowrap">
        <video id="video" playsinline></video>
        <div id="tapOverlay" class="hidden">▶ Tap to sync &amp; play</div>
      </div>
      <div id="browserBar" class="hidden" style="display:flex;gap:6px;align-items:center;background:#1b212e;border:1px solid #2b3346;border-bottom:0;border-radius:12px 12px 0 0;padding:8px">
        <button class="secondary" id="browserReload" style="margin:0;padding:8px 12px" title="Reload">⟳</button>
        <input id="browserUrl" readonly style="flex:1;font-size:13px;padding:9px 12px">
        <button class="secondary" id="browserOpen" style="margin:0;padding:8px 12px" title="Open in new tab">↗ Open</button>
        <button class="secondary" id="browserFs" style="margin:0;padding:8px 12px" title="Fullscreen">⛶</button>
      </div>
      <div id="embedWrap" class="hidden" style="aspect-ratio:16/9;background:#000;border-radius:0 0 12px 12px;overflow:hidden"></div>
      <div class="statusbar">
        <span>Room <b id="roomCode"></b></span>
        <span id="roleLabel"></span>
        <span>👥 <b id="guestCount">1</b> watching</span>
        <span id="playState"></span>
        <span id="syncState"></span>
      </div>
      <div class="row">
        <button class="secondary" id="muteBtn">🔊 Sound on/off</button>
        <button class="secondary" id="fsBtn">⛶ Fullscreen</button>
        <button class="secondary hidden" id="resyncBtn">⟳ Resync to host</button>
        <button class="secondary" id="leaveBtn">Leave</button>
      </div>
      <div id="hostTools" class="hidden">
        <button id="shareBtn" style="width:100%;font-size:18px;padding:16px">🖥️ Share my screen</button>
        <p class="sub">Press it, choose your <b>Stremio window</b>, tick <b>"Share audio"</b> if shown.
        Then play the movie in Stremio — your friend watches your screen live. Pause in Stremio = paused for them too.</p>
        <div class="err" id="shareErr"></div>
        <label>Or paste ANY video link — YouTube, Vimeo, MP4, HLS…</label>
        <div class="linkbox">
          <input id="changeUrl" placeholder="Paste a YouTube / video link here">
          <button class="secondary" id="changeUrlBtn">Play for everyone</button>
        </div>
        <p class="sub" style="margin-top:12px">The video opens for you and all guests.
        You press play/pause/seek — everyone follows in sync.</p>
      </div>
      <p class="sub hidden" id="guestNote" style="margin-top:12px">Waiting for the host to share their screen…
      When they start, the movie appears above. Tap the video for sound/fullscreen.</p>
      <div class="err" id="roomErr"></div>
    </div>
  </section>
</main>

<script>
var $ = function (id) { return document.getElementById(id); };
var room = null;       // { code, role, hostKey }
var ws = null;
var lastState = null;  // last server state
var clockOffset = 0;   // serverTime - clientTime (rough)
var applyingRemote = false;
var hls = null;
var currentSrc = "";

function show(id) {
  ["home", "created", "room"].forEach(function (s) {
    $(s).classList.toggle("hidden", s !== id);
  });
}

document.querySelectorAll("[data-copy]").forEach(function (btn) {
  btn.addEventListener("click", function () {
    var input = $(btn.getAttribute("data-copy"));
    input.select();
    if (navigator.clipboard) navigator.clipboard.writeText(input.value);
    btn.textContent = "Copied ✓";
    setTimeout(function () { btn.textContent = "Copy"; }, 1500);
  });
});

$("createBtn").addEventListener("click", function () {
  $("createErr").textContent = "";
  fetch("/api/rooms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: $("createTitle").value, url: $("createUrl").value.trim() })
  }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (res) {
      if (!res.ok) { $("createErr").textContent = res.d.error || "Could not create room."; return; }
      localStorage.setItem("watchroom-host-" + res.d.code, res.d.hostKey);
      $("createdCode").textContent = res.d.code;
      $("guestLink").value = res.d.roomUrl;
      $("guestAddon").value = res.d.stremioManifest;
      $("hostAddon").value = res.d.hostStremioManifest;
      $("hostInstallBtn").href = "stremio://" + res.d.hostStremioManifest.replace(/^https?:\\/\\//, "");
      room = { code: res.d.code, role: "host", hostKey: res.d.hostKey };
      show("created");
    })
    .catch(function () { $("createErr").textContent = "Network error — try again."; });
});

$("enterHostBtn").addEventListener("click", function () { enterRoom(room.code, "host", room.hostKey); });

$("joinBtn").addEventListener("click", function () {
  var code = $("joinCode").value.trim().toUpperCase();
  if (code.length !== 6) { $("joinErr").textContent = "Enter the 6-character room code."; return; }
  var savedKey = localStorage.getItem("watchroom-host-" + code);
  enterRoom(code, savedKey ? "host" : "guest", savedKey || null);
});

function enterRoom(code, role, hostKey) {
  fetch("/api/rooms/" + code).then(function (r) {
    if (!r.ok) throw new Error("not found");
    return r.json();
  }).then(function () {
    room = { code: code, role: role, hostKey: hostKey };
    history.replaceState(null, "", "/?room=" + code);
    show("room");
    $("roomCode").textContent = code;
    $("roleLabel").innerHTML = role === "host" ? "You are the <b>host</b>" : "You are a <b>guest</b>";
    $("hostTools").classList.toggle("hidden", role !== "host");
    $("guestNote").classList.toggle("hidden", role === "host");
    $("resyncBtn").classList.toggle("hidden", role === "host");
    $("video").controls = role === "host";
    connectWs();
  }).catch(function () {
    $("joinErr").textContent = "Room not found. Check the code — rooms expire after a day idle.";
    show("home");
  });
}

function connectWs() {
  var proto = location.protocol === "https:" ? "wss:" : "ws:";
  var q = "?role=" + room.role + (room.role === "host" ? "&key=" + encodeURIComponent(room.hostKey) : "");
  ws = new WebSocket(proto + "//" + location.host + "/api/rooms/" + room.code + "/ws" + q);
  ws.addEventListener("open", function () {
    if (room.role === "guest") sendSignal({ kind: "hello" });
  });
  ws.addEventListener("message", function (ev) {
    var msg = JSON.parse(ev.data);
    if (msg.type === "presence") { $("guestCount").textContent = msg.guests; return; }
    if (msg.type === "signal") { onSignal(msg.data || {}); return; }
    if (msg.type === "state") {
      if (msg.guests) $("guestCount").textContent = msg.guests;
      applyState(msg.state);
    }
  });
  ws.addEventListener("close", function () {
    if (room) setTimeout(connectWs, 2000); // auto-reconnect; server resends state
  });
  // Host heartbeat: keeps guests locked even after buffering/drift.
  setInterval(function () {
    if (!room || !ws || ws.readyState !== 1) return;
    if (room.role === "host") sendHostState();
    else ws.send(JSON.stringify({ type: "ping" }));
  }, 4000);
}

// --- Screen sharing (host screen -> guests, WebRTC) -----------------------
var myId = "u" + Math.random().toString(36).slice(2, 10);
var peers = {};        // host: guestId -> RTCPeerConnection
var guestIds = {};     // host: known guests
var guestPc = null;    // guest: connection to host
var localStream = null;
var remoteStream = null;
var sharing = false;
var rtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

function sendSignal(data) {
  if (!ws || ws.readyState !== 1) return;
  data.from = myId;
  ws.send(JSON.stringify({ type: "signal", data: data }));
}

function hostOffer(guestId) {
  if (!localStream || peers[guestId]) return;
  var pc = new RTCPeerConnection(rtcConfig);
  peers[guestId] = pc;
  localStream.getTracks().forEach(function (t) { pc.addTrack(t, localStream); });
  pc.onicecandidate = function (e) {
    if (e.candidate) sendSignal({ kind: "ice", to: guestId, candidate: e.candidate });
  };
  pc.createOffer().then(function (offer) {
    return pc.setLocalDescription(offer);
  }).then(function () {
    sendSignal({ kind: "offer", to: guestId, sdp: pc.localDescription });
  }).catch(function () {});
}

function onSignal(d) {
  if (!room || d.from === myId) return;
  if (room.role === "host") {
    if (d.kind === "hello") {
      guestIds[d.from] = true;
      if (sharing) hostOffer(d.from);
    } else if (d.kind === "answer" && peers[d.from]) {
      peers[d.from].setRemoteDescription(d.sdp).catch(function () {});
    } else if (d.kind === "ice" && peers[d.from] && d.candidate) {
      peers[d.from].addIceCandidate(d.candidate).catch(function () {});
    }
    return;
  }
  // guest
  if (d.kind === "offer" && d.to === myId) {
    if (guestPc) guestPc.close();
    guestPc = new RTCPeerConnection(rtcConfig);
    guestPc.ontrack = function (e) {
      remoteStream = e.streams[0];
      var v = $("video");
      v.srcObject = remoteStream;
      v.controls = true;
      $("guestNote").textContent = "Host is sharing — you're watching their screen live.";
      $("roomErr").textContent = "";
      v.play().catch(function () { $("tapOverlay").classList.remove("hidden"); });
    };
    guestPc.onicecandidate = function (e) {
      if (e.candidate) sendSignal({ kind: "ice", candidate: e.candidate });
    };
    guestPc.setRemoteDescription(d.sdp).then(function () {
      return guestPc.createAnswer();
    }).then(function (answer) {
      return guestPc.setLocalDescription(answer);
    }).then(function () {
      sendSignal({ kind: "answer", sdp: guestPc.localDescription });
    }).catch(function () {});
  } else if (d.kind === "ice" && guestPc && d.candidate) {
    guestPc.addIceCandidate(d.candidate).catch(function () {});
  } else if (d.kind === "share-ended") {
    remoteStream = null;
    $("video").srcObject = null;
    $("guestNote").textContent = "Host stopped sharing.";
  }
}

// --- Movie picker (metadata/posters only, via Cinemeta) -------------------
function loadMovies(query) {
  var url = "https://v3-cinemeta.strem.io/catalog/movie/top" +
    (query ? "/search=" + encodeURIComponent(query) : "") + ".json";
  fetch(url).then(function (r) { return r.json(); }).then(function (d) {
    var grid = $("movieGrid");
    grid.innerHTML = "";
    (d.metas || []).slice(0, 24).forEach(function (m) {
      if (!m.poster) return;
      var card = document.createElement("div");
      card.style.cursor = "pointer";
      var img = document.createElement("img");
      img.src = m.poster;
      img.alt = m.name;
      img.loading = "lazy";
      img.style.cssText = "width:100%;border-radius:10px;aspect-ratio:2/3;object-fit:cover;background:#262d3b";
      var label = document.createElement("div");
      label.textContent = m.name + (m.releaseInfo ? " (" + m.releaseInfo + ")" : "");
      label.style.cssText = "font-size:12px;color:#c7cfdd;margin-top:5px;line-height:1.3";
      card.appendChild(img);
      card.appendChild(label);
      card.addEventListener("click", function () { createRoomForMovie(m.name); });
      grid.appendChild(card);
    });
    if (!grid.children.length) $("movieErr").textContent = "No movies found.";
    else $("movieErr").textContent = "";
  }).catch(function () { $("movieErr").textContent = "Could not load movies — check connection."; });
}
function createRoomForMovie(title) {
  fetch("/api/rooms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: title, url: "" })
  }).then(function (r) { return r.json(); }).then(function (d) {
    if (!d.code) throw new Error("failed");
    localStorage.setItem("watchroom-host-" + d.code, d.hostKey);
    $("createdCode").textContent = d.code;
    $("guestLink").value = d.roomUrl;
    $("guestAddon").value = d.stremioManifest;
    $("hostAddon").value = d.hostStremioManifest;
    $("hostInstallBtn").href = "stremio://" + d.hostStremioManifest.replace(/^https?:\\/\\//, "");
    room = { code: d.code, role: "host", hostKey: d.hostKey };
    show("created");
    window.scrollTo(0, 0);
  }).catch(function () { $("movieErr").textContent = "Could not create room — try again."; });
}
var searchTimer = null;
$("movieSearch").addEventListener("input", function () {
  clearTimeout(searchTimer);
  var q = this.value.trim();
  searchTimer = setTimeout(function () { loadMovies(q); }, 450);
});
loadMovies("");

// Theme picker (saved on this device)
function applyTheme(color) {
  document.documentElement.style.setProperty("--accent", color);
  localStorage.setItem("watchroom-theme", color);
}
document.querySelectorAll(".themeDot").forEach(function (dot) {
  dot.addEventListener("click", function () { applyTheme(dot.getAttribute("data-theme")); });
});
var savedTheme = localStorage.getItem("watchroom-theme");
if (savedTheme) applyTheme(savedTheme);

$("shareBtn").addEventListener("click", function () {
  $("shareErr").textContent = "";
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    $("shareErr").textContent = "Screen sharing needs Chrome/Edge on a computer.";
    return;
  }
  navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30 } },
    audio: true
  }).then(function (stream) {
    localStream = stream;
    sharing = true;
    var v = $("video");
    v.srcObject = stream;
    v.muted = true;
    v.controls = false;
    v.play().catch(function () {});
    $("shareBtn").textContent = "🖥️ Sharing… (press Stop sharing in Chrome to end)";
    $("roomErr").textContent = "";
    stream.getVideoTracks()[0].addEventListener("ended", function () {
      sharing = false;
      localStream = null;
      $("video").srcObject = null;
      $("shareBtn").textContent = "🖥️ Share my screen";
      Object.keys(peers).forEach(function (id) { peers[id].close(); delete peers[id]; });
      sendSignal({ kind: "share-ended" });
    });
    Object.keys(guestIds).forEach(hostOffer);
  }).catch(function () {
    $("shareErr").textContent = "Sharing cancelled. Press the button and choose your Stremio window.";
  });
});

// Guest sees the host's live timestamp, ticking every second.
setInterval(function () {
  if (!room || room.role !== "guest" || !lastState || !lastState.url) return;
  var t = Math.floor(targetPosition(lastState));
  var mm = Math.floor(t / 60);
  var ss = ("0" + (t % 60)).slice(-2);
  $("playState").innerHTML = (lastState.playing ? "▶ Host playing at " : "⏸ Host paused at ") +
    "<b>" + mm + ":" + ss + "</b>";
}, 1000);

// Guest keeps saying hello until the host's screen arrives.
setInterval(function () {
  if (room && room.role === "guest" && !remoteStream) sendSignal({ kind: "hello" });
}, 5000);

function sendHostState(extra) {
  if (!ws || ws.readyState !== 1 || room.role !== "host") return;
  var msg;
  if (embedKind === "youtube" && ytPlayer && ytPlayer.getCurrentTime) {
    try {
      msg = {
        type: "host-state",
        playing: ytPlayer.getPlayerState && ytPlayer.getPlayerState() === 1,
        position: ytPlayer.getCurrentTime() || 0
      };
    } catch (e) {
      msg = { type: "host-state", playing: false, position: 0 };
    }
  } else {
    var v = $("video");
    msg = { type: "host-state", playing: !v.paused && !v.ended, position: v.currentTime || 0 };
  }
  if (extra) for (var k in extra) msg[k] = extra[k];
  ws.send(JSON.stringify(msg));
}

function targetPosition(state) {
  if (!state.playing) return state.position;
  var serverNow = Date.now() + clockOffset;
  return state.position + Math.max(0, (serverNow - state.sampledAt) / 1000);
}

// --- Universal link player: YouTube / Vimeo / direct file / any embed ----
var embedKind = null;   // "youtube" | "embed" | "file"
var ytPlayer = null;
var ytPendingId = null;

function youtubeId(url) {
  var markers = ["youtu.be/", "youtube.com/watch?v=", "youtube.com/shorts/", "youtube.com/embed/", "youtube.com/live/"];
  for (var i = 0; i < markers.length; i++) {
    var at = url.indexOf(markers[i]);
    if (at !== -1) {
      var rest = url.slice(at + markers[i].length);
      var id = rest.split(/[?&#/]/)[0];
      if (id.length >= 6) return id;
    }
  }
  return null;
}
function vimeoId(url) {
  var at = url.indexOf("vimeo.com/");
  if (at === -1) return null;
  var id = url.slice(at + 10).split(/[?&#/]/)[0];
  return /^[0-9]+$/.test(id) ? id : null;
}
function showEmbed(html) {
  $("video").classList.add("hidden");
  var wrap = $("embedWrap");
  wrap.classList.remove("hidden");
  wrap.innerHTML = html;
  $("browserBar").classList.remove("hidden");
  $("browserUrl").value = currentSrc || "";
}
function showFilePlayer() {
  $("embedWrap").classList.add("hidden");
  $("embedWrap").innerHTML = "";
  $("browserBar").classList.add("hidden");
  $("video").classList.remove("hidden");
}
$("browserReload").addEventListener("click", function () {
  var url = currentSrc;
  currentSrc = null;
  if (url) setSource(url);
});
$("browserOpen").addEventListener("click", function () {
  if (currentSrc) window.open(currentSrc, "_blank");
});
$("browserFs").addEventListener("click", function () {
  var wrap = $("embedWrap");
  if (wrap.requestFullscreen) wrap.requestFullscreen();
});
window.onYouTubeIframeAPIReady = function () {
  if (ytPendingId) createYtPlayer(ytPendingId);
};
function createYtPlayer(id) {
  ytPendingId = id;
  if (!window.YT || !YT.Player) {
    if (!document.getElementById("ytApi")) {
      var s = document.createElement("script");
      s.id = "ytApi";
      s.src = "https://www.youtube.com/iframe_api";
      document.head.appendChild(s);
    }
    return;
  }
  showEmbed('<div id="ytPlayer" style="width:100%;height:100%"></div>');
  ytPlayer = new YT.Player("ytPlayer", {
    videoId: id,
    width: "100%",
    height: "100%",
    playerVars: { rel: 0, playsinline: 1 },
    events: {
      onReady: function () {
        if (room && room.role === "guest" && lastState) applyState(lastState);
      },
      onStateChange: function () {
        if (room && room.role === "host") sendHostState();
      }
    }
  });
}
function setSource(url) {
  if (!url || url === currentSrc) return;
  currentSrc = url;
  var yt = youtubeId(url);
  if (yt) {
    embedKind = "youtube";
    if (ytPlayer && ytPlayer.loadVideoById) {
      showEmbed('<div id="ytPlayer" style="width:100%;height:100%"></div>');
      createYtPlayer(yt);
    } else {
      createYtPlayer(yt);
    }
    return;
  }
  var vm = vimeoId(url);
  if (vm) {
    embedKind = "embed";
    showEmbed('<iframe src="https://player.vimeo.com/video/' + vm +
      '?autoplay=1" style="width:100%;height:100%;border:0" allow="autoplay; fullscreen" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation allow-forms"></iframe>');
    return;
  }
  var lower = url.toLowerCase();
  var isFile = lower.indexOf(".mp4") !== -1 || lower.indexOf(".webm") !== -1 ||
    lower.indexOf(".m3u8") !== -1 || lower.indexOf(".mov") !== -1;
  if (!isFile && url.indexOf("http") === 0) {
    // Any other site link: open it embedded for everyone.
    embedKind = "embed";
    showEmbed('<iframe src="' + url.replace(/"/g, "") +
      '" style="width:100%;height:100%;border:0" allow="autoplay; fullscreen" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation allow-forms"></iframe>');
    return;
  }
  embedKind = "file";
  showFilePlayer();
  var v = $("video");
  if (hls) { hls.destroy(); hls = null; }
  if (/\\.m3u8(\\?|$)/i.test(url) && !v.canPlayType("application/vnd.apple.mpegurl") && window.Hls && Hls.isSupported()) {
    hls = new Hls();
    hls.loadSource(url);
    hls.attachMedia(v);
  } else {
    v.src = url;
  }
}

function applyState(state) {
  lastState = state;
  clockOffset = state.serverTime - Date.now();
  $("roomTitle").textContent = state.title || ("Watch Room " + state.code);
  $("playState").innerHTML = state.playing ? "▶ <b>Playing</b>" : "⏸ <b>Paused</b>";
  if (sharing || remoteStream) { $("roomErr").textContent = ""; return; }
  if (!state.url) {
    $("roomErr").textContent = room.role === "host"
      ? "Press Share my screen above, or set a video link below."
      : "Waiting for the host to share their screen…";
    return;
  }
  $("roomErr").textContent = "";
  setSource(state.url);
  if (room.role === "host") return; // host drives; never fight their player

  var target0 = targetPosition(state);
  if (embedKind === "youtube") {
    if (ytPlayer && ytPlayer.seekTo) {
      try {
        var cur = ytPlayer.getCurrentTime ? ytPlayer.getCurrentTime() : 0;
        if (Math.abs(cur - target0) > 1.5) ytPlayer.seekTo(target0, true);
        if (state.playing) ytPlayer.playVideo();
        else ytPlayer.pauseVideo();
        $("syncState").textContent = "synced to host ✓";
      } catch (e) {}
    }
    return;
  }
  if (embedKind === "embed") {
    $("syncState").textContent = "opened for everyone ✓";
    return;
  }
  var v = $("video");
  var target = targetPosition(state);
  applyingRemote = true;
  if (Math.abs((v.currentTime || 0) - target) > 1.5) {
    try { v.currentTime = target; } catch (e) {}
  }
  if (state.playing && v.paused) {
    var p = v.play();
    if (p && p.catch) p.catch(function () { $("tapOverlay").classList.remove("hidden"); });
  } else if (!state.playing && !v.paused) {
    v.pause();
    try { v.currentTime = target; } catch (e) {}
  }
  $("syncState").textContent = "synced ✓";
  setTimeout(function () { applyingRemote = false; }, 300);
}

// Host player events -> room
["play", "pause", "seeked"].forEach(function (evt) {
  $("video").addEventListener(evt, function () {
    if (room && room.role === "host" && !applyingRemote) sendHostState();
  });
});

$("tapOverlay").addEventListener("click", function () {
  $("tapOverlay").classList.add("hidden");
  if (embedKind === "youtube" && ytPlayer) {
    if (lastState) ytPlayer.seekTo(targetPosition(lastState), true);
    ytPlayer.playVideo();
    return;
  }
  var v = $("video");
  if (lastState) { try { v.currentTime = targetPosition(lastState); } catch (e) {} }
  v.play();
});

$("muteBtn").addEventListener("click", function () {
  var v = $("video");
  v.muted = !v.muted;
  if (!v.muted && v.paused && lastState && lastState.playing) v.play();
});
$("fsBtn").addEventListener("click", function () {
  var v = $("video");
  if (v.requestFullscreen) v.requestFullscreen();
  else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
});
$("resyncBtn").addEventListener("click", function () {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "sync-request" }));
  if (lastState) applyState(lastState);
});
$("changeUrlBtn").addEventListener("click", function () {
  var url = $("changeUrl").value.trim();
  if (!url) return;
  setSource(url);
  sendHostState({ url: url, position: 0, playing: false });
});
$("leaveBtn").addEventListener("click", function () {
  room = null;
  if (ws) ws.close();
  $("video").pause();
  history.replaceState(null, "", "/");
  show("home");
});

// Deep link: /?room=CODE
var params = new URLSearchParams(location.search);
var linked = (params.get("room") || "").toUpperCase();
if (linked.length === 6) {
  $("joinCode").value = linked;
  var saved = localStorage.getItem("watchroom-host-" + linked);
  enterRoom(linked, saved ? "host" : "guest", saved || null);
}
</script>
</body>
</html>`;
