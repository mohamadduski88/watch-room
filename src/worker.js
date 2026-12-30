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

    // Global recommended-sites store (stored in dedicated DO "__global_sites__").
    if (path.startsWith("/sites-config")) {
      const envAdminKey = this.env && typeof this.env.ADMIN_KEY === "string" ? this.env.ADMIN_KEY.trim() : "";
      const storedHash = (await this.state.storage.get("adminKeyHash")) || "";
      const adminConfigured = Boolean(envAdminKey || storedHash);
      const getSites = async () => (await this.state.storage.get("recommendedSites")) || [];
      const checkAdmin = async (key) => {
        if (!key || typeof key !== "string") return false;
        const candidate = key.trim();
        if (!candidate) return false;
        if (envAdminKey) return (await sha256(candidate)) === (await sha256(envAdminKey));
        if (!storedHash) return false;
        return (await sha256(candidate)) === storedHash;
      };
      const normalizeSite = (raw) => {
        if (!raw) return null;
        let urlStr = "";
        let labelStr = "";
        if (typeof raw === "string") {
          urlStr = raw.trim();
        } else if (typeof raw === "object") {
          urlStr = (raw.url || "").toString().trim();
          labelStr = (raw.label || "").toString().trim();
        }
        if (!urlStr) return null;
        if (!/^https?:\/\//i.test(urlStr)) urlStr = "https://" + urlStr;
        if (!validVideoUrl(urlStr)) return null;
        try {
          const parsed = new URL(urlStr);
          const cleanUrl = parsed.href;
          const cleanLabel = (labelStr || parsed.hostname.replace(/^www\./i, "")).slice(0, 80);
          const category = raw && typeof raw === "object" ? (raw.category || "").toString().trim().slice(0, 40) : "";
          return { url: cleanUrl, label: cleanLabel, category };
        } catch {
          return null;
        }
      };

      if (path === "/sites-config" && request.method === "GET") {
        return json({ sites: await getSites(), adminConfigured });
      }
      if (path === "/sites-config/setup" && request.method === "POST") {
        if (adminConfigured) return json({ error: "Admin key is already configured." }, 409);
        const body = await request.json().catch(() => ({}));
        const key = (body.adminKey || "").toString().trim();
        if (key.length < 4) return json({ error: "Admin key must be at least 4 characters." }, 400);
        await this.state.storage.put("adminKeyHash", await sha256(key));
        return json({ ok: true, adminConfigured: true });
      }
      if (path === "/sites-config/verify" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const ok = await checkAdmin(body.adminKey);
        return json({ ok, adminConfigured }, ok ? 200 : 403);
      }
      if (path === "/sites-config/add" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (!(await checkAdmin(body.adminKey))) return json({ error: "Invalid admin key." }, 403);
        const incoming = Array.isArray(body.sites) ? body.sites : (body.url ? [body] : []);
        const current = await getSites();
        const seen = new Set(current.map((s) => s.url));
        let added = 0;
        for (const item of incoming) {
          const norm = normalizeSite(item);
          if (norm && !seen.has(norm.url)) {
            current.push(norm);
            seen.add(norm.url);
            added++;
          }
        }
        await this.state.storage.put("recommendedSites", current);
        return json({ ok: true, added, sites: current });
      }
      if (path === "/sites-config/remove" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (!(await checkAdmin(body.adminKey))) return json({ error: "Invalid admin key." }, 403);
        const targets = new Set(Array.isArray(body.urls) ? body.urls.map(String) : [(body.url || "").toString().trim()]);
        const current = await getSites();
        const next = current.filter((s) => !targets.has(s.url));
        await this.state.storage.put("recommendedSites", next);
        return json({ ok: true, sites: next });
      }
      if (path === "/sites-config/clear" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (!(await checkAdmin(body.adminKey))) return json({ error: "Invalid admin key." }, 403);
        await this.state.storage.put("recommendedSites", []);
        return json({ ok: true, sites: [] });
      }
      return json({ error: "not found" }, 404);
    }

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
    if (msg.type === "countdown" && role === "host") {
      this.broadcast({ type: "countdown", startAt: Date.now() + 3000, serverTime: Date.now() });
      return;
    }
    if (msg.type === "chat") {
      const text = String(msg.text || "").slice(0, 500).trim();
      if (text) {
        this.broadcast({ type: "chat", from: role, name: String(msg.name || role).slice(0, 30), text });
      }
      return;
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
    version: "1.16.0",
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
          "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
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
        version: "1.16.0",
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
    if (parts[0] === "manifest.webmanifest") {
      return new Response(JSON.stringify({
        name: "Watch Room", short_name: "Watch Room",
        description: "Watch together, synced. Host controls playback.",
        start_url: "/", scope: "/", display: "standalone",
        background_color: "#0d0f14", theme_color: "#0d0f14",
        icons: [
          { src: "/img/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/img/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/img/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
        ]
      }), { headers: { "content-type": "application/manifest+json", "cache-control": "no-store" } });
    }
    if (parts[0] === "sw.js") {
      return new Response(
        "self.addEventListener('install',function(e){self.skipWaiting()});" +
        "self.addEventListener('activate',function(e){e.waitUntil(clients.claim())});" +
        "self.addEventListener('fetch',function(e){e.respondWith(fetch(e.request).catch(function(){return caches.match(e.request)}))});",
        { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
    }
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

    // --- API: recommended sites (admin-managed) ----------------------------
    if (parts[0] === "api" && parts[1] === "sites" && parts.length === 2) {
      const store = roomStub(env, "__global_sites__");
      if (request.method === "GET") {
        return store.fetch("https://sites/sites-config");
      }
      if (request.method === "POST") {
        return store.fetch("https://sites/sites-config/add", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: await request.text(),
        });
      }
      if (request.method === "DELETE") {
        const body = await request.json().catch(() => ({}));
        const endpoint = body.all ? "/sites-config/clear" : "/sites-config/remove";
        return store.fetch("https://sites" + endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      }
    }
    if (parts[0] === "api" && parts[1] === "admin" && parts.length === 3 && request.method === "POST") {
      const store = roomStub(env, "__global_sites__");
      if (parts[2] === "setup" || parts[2] === "verify") {
        return store.fetch("https://sites/sites-config/" + parts[2], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: await request.text(),
        });
      }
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
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0d0f14">
<link rel="apple-touch-icon" href="/img/icon-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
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
  #playerWrap:fullscreen { width:100vw; height:100vh; max-width:none; border-radius:0; }
  #playerWrap:fullscreen #embedWrap { aspect-ratio:auto; width:100%; height:100%; border-radius:0; }
  #playerWrap:fullscreen #embedWrap iframe, #playerWrap:fullscreen #ytPlayer { width:100% !important; height:100% !important; }
  #playerWrap:fullscreen .videowrap { width:100%; height:100%; }
  #playerWrap:fullscreen video { width:100%; height:100%; object-fit:contain; }
  @media (max-width: 640px) {
    main { padding: 10px 8px 32px; }
    h1 { font-size: 22px; }
    .card { padding: 14px 12px; border-radius: 14px; }
    input, textarea { font-size: 16px; }
    button { min-height: 44px; }
    .row { display:flex; flex-wrap:wrap; gap:6px; }
    .row button { flex:1 1 30%; margin:0; }
    #browserBar { flex-wrap:wrap; }
    #browserUrl { flex:1 1 100% !important; order:-1; }
    #chatPanel { width: 82% !important; }
    .linkbox { flex-wrap:wrap; }
    .linkbox input { flex:1 1 100%; }
    .site-grid { display:flex; flex-wrap:wrap; gap:8px; }
    .site-chip { padding:12px 14px; font-size:15px; }
    #playerWrap { border-radius:10px; overflow:hidden; }
    #embedWrap { aspect-ratio: 16/10; }
  }
  .hidden { display:none !important; }
  #tapOverlay { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
                background:rgba(0,0,0,.55); border-radius:12px; font-size:20px; font-weight:700; cursor:pointer; }
  .videowrap { position:relative; }
  .site-picker { margin-top:10px; background:#0d0f14; border:1px solid #2c3547; border-radius:12px; padding:12px; }
  .site-picker-head { display:flex; gap:8px; align-items:center; margin-bottom:10px; }
  .site-picker-head input { flex:1; font-size:13px; padding:8px 10px; }
  .site-picker-head button { margin-top:0; padding:7px 11px; font-size:13px; }
  .site-grid { display:flex; flex-wrap:wrap; gap:6px; max-height:220px; overflow-y:auto; padding-right:2px; }
  .site-chip { margin:0; padding:7px 11px; font-size:13px; font-weight:500; background:#1b212e;
               border:1px solid #2b3346; border-radius:8px; color:#eef1f6; cursor:pointer; }
  .site-chip:hover { background:#273145; border-color:#4b5c7d; }
  .site-note { color:#9aa6b8; font-size:12px; margin:8px 0 0; line-height:1.4; }
  .browser-hint { color:#9aa6b8; font-size:12px; margin:6px 2px 0; }
  .site-item { display:inline-flex; align-items:center; gap:0; }
  .site-del { margin:0 0 0 2px; padding:7px 8px; font-size:12px; background:#2a1920; border:1px solid #592634;
              border-radius:8px; color:#ff8090; cursor:pointer; }
  .site-del:hover { background:#44202b; }
  .admin-panel { margin-top:10px; padding-top:10px; border-top:1px solid #262d3b; }
  .admin-panel textarea { width:100%; min-height:76px; padding:9px 10px; border-radius:8px;
                          border:1px solid #2c3547; background:#141820; color:#eef1f6;
                          font-size:13px; font-family:inherit; resize:vertical; margin-top:6px; }
  .admin-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-top:8px; }
  .admin-row input { flex:1; min-width:140px; font-size:13px; padding:8px 10px; }
  .admin-row button { margin-top:0; padding:8px 12px; font-size:13px; }
  .admin-status { font-size:12px; margin-top:6px; min-height:16px; color:#9aa6b8; }
  .admin-status.ok { color:#4ade80; }
  .admin-status.err { color:#ff6b6b; }
</style>
</head>
<body>
<main>
  <h1>🎬 Watch Room</h1>
  <p class="sub">Watch together, simple: <b>1)</b> create a room <b>2)</b> send the code to your friend
  <b>3)</b> paste a video link — it plays for everyone, in sync.</p>

  <section id="home">
    <div class="card">
      <h2 style="margin:0">Create a room (host)</h2>
      
      <button id="createBtn" style="width:100%;font-size:18px;padding:16px">➕ Create room — get my code</button>
      <div class="err" id="createErr"></div>
    </div>
    <div class="card">
      <h2 style="margin:0">Join a room (guest)</h2>
      <label>Room code</label>
      <input id="joinCode" class="code" maxlength="6" placeholder="ABC123">
      <button id="joinBtn">Join room</button>
      <div class="err" id="joinErr"></div>
    </div>
    <div class="card" id="installCard">
      <h2 style="margin:0">📱 Install as app</h2>
      
      <button id="installBtn" style="width:100%;font-size:17px;padding:15px">📲 Install Watch Room</button>
      <p class="sub hidden" id="installHint" style="margin:8px 0 0"></p>
    </div>
  </section>

  <section id="created" class="hidden">
    <div class="card">
      <div style="text-align:center;color:#9aa6b8">Send this code to your friend</div>
      <div class="bigcode" id="createdCode"></div>
      <label>Or send this link — it opens the room for them</label>
      <div class="linkbox"><input id="guestLink" readonly><button class="secondary" data-copy="guestLink">Copy</button></div>
      <button id="enterHostBtn" style="width:100%;font-size:18px;padding:16px">Enter room →</button>
    </div>
  </section>

  <section id="room" class="hidden">
    <div class="card">
      <h2 id="roomTitle" style="margin:0 0 10px"></h2>
      <div id="playerWrap" style="position:relative;background:#000;border-radius:12px">
      <div class="videowrap">
        <video id="video" playsinline></video>
        <div id="tapOverlay" class="hidden" style="z-index:6">▶ Tap to sync &amp; play</div>
      </div>
      <div id="hostDrawer" class="hidden" style="position:absolute;top:0;left:0;right:0;z-index:9;background:rgba(10,13,20,.92);padding:8px;border-radius:0 0 14px 14px">
      <button class="secondary" id="countdownBtn" style="margin:0 0 8px;padding:8px 14px;min-height:0">⏱️ Start in 3…</button>
      <button class="secondary" id="drawerCloseBtn" style="margin:0 0 8px;padding:8px 14px;min-height:0">✕ Close</button>
      <div id="browserBar" style="display:flex;gap:6px;align-items:center;background:#1b212e;border:1px solid #2b3346;border-bottom:0;border-radius:12px 12px 0 0;padding:8px">
        <button class="secondary" id="browserReload" style="margin:0;padding:8px 12px" title="Reload">⟳</button>
        <button class="secondary" id="browserSites" style="margin:0;padding:8px 12px" title="Browse recommended sites">Sites</button>
        <input id="browserUrl" readonly style="flex:1;font-size:13px;padding:9px 12px">
        <button class="secondary" id="browserGo" style="margin:0;padding:8px 12px" title="Bring everyone to this link">📍 Bring everyone here</button>
        <button class="secondary" id="browserOpen" style="margin:0;padding:8px 12px" title="Open in new tab">↗ Open</button>
        <button class="secondary" id="sandboxBtn" style="margin:0;padding:8px 12px" title="If a site will not open, tap this">🔓 Unblock</button>
        <button class="secondary" id="browserFs" style="margin:0;padding:8px 12px" title="Fullscreen">⛶</button>
      </div>
      </div>
      <div id="embedWrap" class="hidden" style="aspect-ratio:16/9;background:#000;border-radius:0 0 12px 12px;overflow:hidden"></div>
      <div id="guestLock" class="hidden" style="position:absolute;inset:0;z-index:5;display:flex;align-items:flex-end;justify-content:center;padding:10px;background:transparent;cursor:not-allowed">
        <span style="background:rgba(0,0,0,.65);color:#fff;font-size:13px;padding:6px 12px;border-radius:999px">🔒 Host controls playback</span>
      </div>
      <div style="position:absolute;left:8px;top:50%;transform:translateY(-50%);z-index:8;display:flex;flex-direction:column;gap:6px">
        <button class="secondary hidden" id="drawerBtn" title="Host controls" style="margin:0;background:rgba(0,0,0,.55);color:#fff;padding:8px 10px;min-height:0">☰</button>
        <button class="secondary" id="micBtn" title="Talk" style="margin:0;background:rgba(0,0,0,.55);color:#fff;padding:8px 10px;min-height:0">🎙️</button>
        <button class="secondary" id="voiceMuteBtn" title="Mute voice" style="margin:0;background:rgba(0,0,0,.55);color:#fff;padding:8px 10px;min-height:0">🔊</button>
        <button class="secondary" id="chatToggleBtn" title="Chat" style="margin:0;background:rgba(0,0,0,.55);color:#fff;padding:8px 10px;min-height:0;position:relative;z-index:9">💬</button>
      </div>
      <div id="chatPanel" class="hidden" style="position:absolute;right:0;top:0;bottom:0;z-index:8;width:min(300px,72%);background:transparent;pointer-events:none;display:flex;flex-direction:column;padding:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><span style="font-weight:700;color:#fff">💬 Chat</span><button class="secondary" id="chatCloseBtn" style="margin:0;padding:6px 12px;min-height:0;pointer-events:auto;background:rgba(0,0,0,.55);color:#fff">✕</button></div>
        <div id="chatList" style="flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:6px;font-size:14px;color:#fff;justify-content:flex-end"></div>
        <div style="display:flex;gap:6px;margin-top:10px;pointer-events:auto">
          <input id="chatInput" placeholder="Say something…" maxlength="500" style="flex:1;min-width:0">
          <button class="secondary" id="chatSend" style="margin:0">Send</button>
        </div>
      </div>
      </div>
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
      <div id="countOverlay" class="hidden" style="position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);font-size:120px;font-weight:800;color:#fff;pointer-events:none"></div>
      <div id="voiceAudios"></div>
      <div id="hostTools" class="hidden">
        <label>Video link</label>
        <div class="linkbox">
          <input id="changeUrl" placeholder="Click for recommended sites, or paste a video link">
          <button class="secondary" id="sitesToggleBtn" type="button">Sites ▾</button>
          <button class="secondary" id="changeUrlBtn" type="button">Play for everyone</button>
        </div>
        <div id="sitePicker" class="site-picker hidden">
          <div class="site-picker-head">
            <input id="siteFilter" placeholder="Search websites...">
            <button class="secondary" id="adminToggleBtn" type="button">Admin</button>
            <button class="secondary" id="siteCloseBtn" type="button">Close</button>
          </div>
          <div id="siteCats" style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0"></div>
          <div id="siteGrid" class="site-grid"></div>
          <button class="secondary hidden" id="removeSelectedBtn" type="button" style="margin-top:10px">🗑️ Remove selected</button>
          <div id="adminPanel" class="admin-panel hidden">
            <div id="adminAuthBox">
              <div class="admin-row">
                <input id="adminKeyInput" type="password" placeholder="Enter admin key">
                <button id="adminAuthBtn" type="button">Unlock</button>
              </div>
              <div id="adminAuthHint" class="site-note"></div>
            </div>
            <div id="adminEditBox" class="hidden">
              <div class="site-note" style="margin-top:0"><b>Admin mode unlocked</b> — paste one website per line (e.g. <code>example.com</code> or <code>https://example.com</code>).</div>
              <input id="adminCategoryInput" placeholder="Section name — e.g. Music, YouTube, Movies (you choose)" style="margin-bottom:8px">
              <textarea id="adminSitesInput" placeholder="example.com&#10;another-site.org"></textarea>
              <div class="admin-row">
                <button id="adminAddSitesBtn" type="button">Add sites</button>
                <button class="secondary" id="adminClearSitesBtn" type="button">Clear all</button>
                <button class="secondary" id="adminLockBtn" type="button">Lock</button>
              </div>
            </div>
            <div id="adminStatus" class="admin-status"></div>
          </div>
          
        </div>
        
      </div>
      <p class="sub hidden" id="guestNote" style="margin-top:12px"></p>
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
    body: JSON.stringify({ title: "", url: "" })
  }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (res) {
      if (!res.ok) { $("createErr").textContent = res.d.error || "Could not create room."; return; }
      localStorage.setItem("watchroom-host-" + res.d.code, res.d.hostKey);
      $("createdCode").textContent = res.d.code;
      $("guestLink").value = res.d.roomUrl;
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
    $("guestLock").classList.toggle("hidden", role === "host");
    $("browserUrl").readOnly = role !== "host";
    $("drawerBtn").classList.toggle("hidden", role !== "host");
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
    sendSignal({ kind: "v-hello" });
  });
  ws.addEventListener("message", function (ev) {
    var msg = JSON.parse(ev.data);
    if (msg.type === "presence") { $("guestCount").textContent = msg.guests; return; }
    if (msg.type === "signal") { onSignal(msg.data || {}); return; }
    if (msg.type === "chat") { addChat(msg.name, msg.text); return; }
    if (msg.type === "countdown") { runCountdown(msg.startAt - (Date.now() + clockOffset)); return; }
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
  if (d.kind && d.kind.indexOf("v-") === 0) { onVoiceSignal(d); return; }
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
  if (room && room.role === "guest" && ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: "sync-request" }));
  }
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
  document.querySelector(".videowrap").classList.add("hidden");
  var wrap = $("embedWrap");
  wrap.classList.remove("hidden");
  wrap.innerHTML = html;
  if (!room || room.role === "host") $("drawerBtn").classList.remove("hidden");
  $("browserUrl").value = currentSrc || "";
}
function showFilePlayer() {
  $("embedWrap").classList.add("hidden");
  $("embedWrap").innerHTML = "";
  
  document.querySelector(".videowrap").classList.remove("hidden");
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
function bringEveryoneHere() {
  var url = $("browserUrl").value.trim();
  if (!url) return;
  if (url.indexOf("http") !== 0) url = "https://" + url;
  currentSrc = null;
  setSource(url);
  sendHostState({ url: url, position: 0, playing: false });
  $("hostDrawer").classList.add("hidden");
}
$("browserGo").addEventListener("click", bringEveryoneHere);
$("browserUrl").addEventListener("keydown", function (e) {
  if (e.key === "Enter") bringEveryoneHere();
});
$("sandboxBtn").addEventListener("click", function () {
  var frame = document.querySelector("#embedWrap iframe");
  if (!frame) return;
  if (frame.hasAttribute("sandbox")) {
    frame.removeAttribute("sandbox");
    $("sandboxBtn").textContent = "🔒 Block popups";
  } else {
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation allow-forms allow-modals");
    $("sandboxBtn").textContent = "🔓 Unblock";
  }
  frame.src = frame.src;
});
$("browserFs").addEventListener("click", function () {
  goFullscreen();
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
  if (url.indexOf("youtube.com") !== -1 || url.indexOf("youtu.be") !== -1) {
    embedKind = "embed";
    showEmbed('<div style="height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;background:#121826;color:#e8ecf4">' +
      '<div style="font-size:40px">▶️</div>' +
      '<div style="font-weight:700;font-size:18px">YouTube blocks its homepage inside other sites</div>' +
      '<div style="color:#9aa7bd;max-width:420px">Open YouTube, find the video, copy its link, paste it in the address bar above and press Bring everyone here. Video links play synced for everyone.</div>' +
      '<a href="https://www.youtube.com" target="_blank" rel="noopener" style="background:#ff0033;color:#fff;padding:12px 20px;border-radius:12px;text-decoration:none;font-weight:700">Open YouTube</a></div>');
    return;
  }
  var vm = vimeoId(url);
  if (vm) {
    embedKind = "embed";
    showEmbed('<iframe src="https://player.vimeo.com/video/' + vm +
      '?autoplay=1" style="width:100%;height:100%;border:0" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation allow-forms allow-modals"></iframe>');
    return;
  }
  var lower = url.toLowerCase();
  var isFile = lower.indexOf(".mp4") !== -1 || lower.indexOf(".webm") !== -1 ||
    lower.indexOf(".m3u8") !== -1 || lower.indexOf(".mov") !== -1;
  if (!isFile && url.indexOf("http") === 0) {
    // Any other site link: open it embedded for everyone.
    embedKind = "embed";
    showEmbed('<iframe src="' + url.replace(/"/g, "") +
      '" style="width:100%;height:100%;border:0" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation allow-forms allow-modals"></iframe>');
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
      ? "Paste a video link below."
      : "Waiting for the host to paste a link…";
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
function goFullscreen() {
  var w = $("playerWrap");
  if (document.fullscreenElement) { document.exitFullscreen(); return; }
  var p = w.requestFullscreen ? w.requestFullscreen() : Promise.resolve();
  Promise.resolve(p).then(function () {
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock("landscape").catch(function () {});
    }
  }).catch(function () {});
}
document.addEventListener("fullscreenchange", function () {
  if (!document.fullscreenElement && screen.orientation && screen.orientation.unlock) {
    try { screen.orientation.unlock(); } catch (e) {}
  }
});
$("fsBtn").addEventListener("click", goFullscreen);
$("resyncBtn").addEventListener("click", function () {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "sync-request" }));
  if (lastState) applyState(lastState);
});
// --- Admin-managed recommended sites picker --------------------------------
var recommendedSites = [];
var adminConfigured = false;
var adminKey = localStorage.getItem("watchroom-admin-key") || "";
var adminUnlocked = false;

function setAdminStatus(msg, kind) {
  var el = $("adminStatus");
  el.textContent = msg || "";
  el.className = "admin-status" + (kind ? " " + kind : "");
}

function updateAdminUi() {
  $("adminAuthBox").classList.toggle("hidden", adminUnlocked);
  $("adminEditBox").classList.toggle("hidden", !adminUnlocked);
  if (!adminConfigured) {
    $("adminKeyInput").placeholder = "Create your admin key (min 4 chars)";
    $("adminAuthBtn").textContent = "Set admin key";
    $("adminAuthHint").textContent = "No admin key is set yet. Pick one now to manage website recommendations.";
  } else {
    $("adminKeyInput").placeholder = "Enter admin key";
    $("adminAuthBtn").textContent = "Unlock";
    $("adminAuthHint").textContent = "Enter the admin key to add or remove recommended websites.";
  }
}

function fetchRecommendedSites() {
  return fetch("/api/sites").then(function (r) { return r.json(); }).then(function (data) {
    recommendedSites = Array.isArray(data.sites) ? data.sites : [];
    adminConfigured = Boolean(data.adminConfigured);
    if (adminKey && adminConfigured) {
      fetch("/api/admin/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adminKey: adminKey })
      }).then(function (r) { return r.json(); }).then(function (v) {
        adminUnlocked = Boolean(v.ok);
        if (!adminUnlocked) { adminKey = ""; localStorage.removeItem("watchroom-admin-key"); }
        updateAdminUi();
        renderSiteGrid($("siteFilter").value);
      }).catch(function () {});
    } else {
      updateAdminUi();
      renderSiteGrid($("siteFilter").value);
    }
  }).catch(function () {});
}

function openSitePicker() {
  $("sitePicker").classList.remove("hidden");
  fetchRecommendedSites();
  renderSiteGrid($("siteFilter").value);
}
function closeSitePicker() {
  $("sitePicker").classList.add("hidden");
}
var siteCat = "All";
var selectedSites = {};
function siteCategory(item) {
  return (item.category || "").trim() || "Other";
}
function renderSiteCats() {
  var cats = ["All"];
  recommendedSites.forEach(function (item) {
    var c = siteCategory(item);
    if (cats.indexOf(c) === -1) cats.push(c);
  });
  var box = $("siteCats");
  box.innerHTML = "";
  cats.forEach(function (c) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "secondary";
    b.style.margin = "0";
    b.style.padding = "7px 12px";
    if (c === siteCat) { b.style.background = "#6c5cff"; b.style.color = "#fff"; }
    b.textContent = c;
    b.addEventListener("click", function () { siteCat = c; renderSiteGrid($("siteFilter").value); });
    box.appendChild(b);
  });
}
function renderSiteGrid(filterText) {
  renderSiteCats();
  var q = (filterText || "").trim().toLowerCase();
  var grid = $("siteGrid");
  grid.innerHTML = "";
  var matches = recommendedSites.filter(function (item) {
    var hay = ((item.label || "") + " " + (item.url || "")).toLowerCase();
    return (!q || hay.indexOf(q) !== -1) && (siteCat === "All" || siteCategory(item) === siteCat);
  });
  if (!matches.length) {
    var empty = document.createElement("span");
    empty.className = "site-note";
    empty.style.margin = "0";
    empty.textContent = recommendedSites.length
      ? "No matching sites."
      : "No saved websites yet. Click Admin to set your key and add recommendations.";
    grid.appendChild(empty);
    return;
  }
  matches.forEach(function (item) {
    var wrap = document.createElement("span");
    wrap.className = "site-item";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "site-chip";
    btn.textContent = item.label || item.url;
    btn.title = item.url;
    btn.addEventListener("click", function () {
      $("changeUrl").value = item.url;
      closeSitePicker();
      setSource(item.url);
      sendHostState({ url: item.url, position: 0, playing: false });
    });
    if (adminUnlocked) {
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!selectedSites[item.url];
      cb.style.width = "20px"; cb.style.height = "20px";
      cb.addEventListener("change", function () {
        if (cb.checked) selectedSites[item.url] = true; else delete selectedSites[item.url];
        updateRemoveSelected();
      });
      wrap.appendChild(cb);
    }
    wrap.appendChild(btn);
    if (adminUnlocked) {
      var del = document.createElement("button");
      del.type = "button";
      del.className = "site-del";
      del.title = "Remove " + item.url;
      del.textContent = "×";
      del.addEventListener("click", function (ev) {
        ev.stopPropagation();
        fetch("/api/sites", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adminKey: adminKey, url: item.url })
        }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (res) {
            if (!res.ok) { setAdminStatus(res.d.error || "Could not remove site.", "err"); return; }
            recommendedSites = res.d.sites || [];
            renderSiteGrid($("siteFilter").value);
            setAdminStatus("Removed.", "ok");
          });
      });
      wrap.appendChild(del);
    }
    grid.appendChild(wrap);
  });
}

$("changeUrl").addEventListener("focus", openSitePicker);
$("changeUrl").addEventListener("click", openSitePicker);
$("sitesToggleBtn").addEventListener("click", function () {
  if ($("sitePicker").classList.contains("hidden")) openSitePicker();
  else closeSitePicker();
});
$("browserSites").addEventListener("click", function () {
  openSitePicker();
  $("sitePicker").scrollIntoView({ behavior: "smooth", block: "nearest" });
});
$("siteCloseBtn").addEventListener("click", closeSitePicker);
$("siteFilter").addEventListener("input", function () {
  renderSiteGrid(this.value);
});
function updateRemoveSelected() {
  var n = Object.keys(selectedSites).length;
  var b = $("removeSelectedBtn");
  b.classList.toggle("hidden", !(adminUnlocked && n));
  b.textContent = "🗑️ Remove selected (" + n + ")";
}
$("removeSelectedBtn").addEventListener("click", function () {
  var urls = Object.keys(selectedSites);
  if (!urls.length) return;
  fetch("/api/sites", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ adminKey: adminKey, urls: urls })
  }).then(function (r) { return r.json(); }).then(function (d) {
    recommendedSites = d.sites || [];
    selectedSites = {};
    renderSiteGrid($("siteFilter").value);
    updateRemoveSelected();
    setAdminStatus("Removed " + urls.length + " sites.", "ok");
  });
});
$("adminToggleBtn").addEventListener("click", function () {
  $("adminPanel").classList.toggle("hidden");
  setAdminStatus("", "");
  updateAdminUi();
});
$("adminAuthBtn").addEventListener("click", function () {
  var key = $("adminKeyInput").value.trim();
  if (!key) { setAdminStatus("Enter an admin key first.", "err"); return; }
  var endpoint = adminConfigured ? "/api/admin/verify" : "/api/admin/setup";
  fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ adminKey: key })
  }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (res) {
      if (!res.ok) { setAdminStatus(res.d.error || "Invalid admin key.", "err"); return; }
      adminConfigured = true;
      adminUnlocked = true;
      adminKey = key;
      localStorage.setItem("watchroom-admin-key", key);
      $("adminKeyInput").value = "";
      updateAdminUi();
      renderSiteGrid($("siteFilter").value);
      setAdminStatus(endpoint === "/api/admin/setup" ? "Admin key created and unlocked." : "Admin unlocked.", "ok");
    }).catch(function () {
      setAdminStatus("Network error — try again.", "err");
    });
});
$("adminAddSitesBtn").addEventListener("click", function () {
  var raw = $("adminSitesInput").value.trim();
  if (!raw) { setAdminStatus("Paste at least one website URL.", "err"); return; }
  var lines = raw.split(/[\\r\\n,]+/).map(function (s) { return s.trim(); }).filter(Boolean);
  fetch("/api/sites", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ adminKey: adminKey, sites: lines })
  }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (res) {
      if (!res.ok) { setAdminStatus(res.d.error || "Could not add sites.", "err"); return; }
      recommendedSites = res.d.sites || [];
      $("adminSitesInput").value = "";
      renderSiteGrid($("siteFilter").value);
      setAdminStatus("Added " + res.d.added + " site(s). Total: " + recommendedSites.length + ".", "ok");
    }).catch(function () {
      setAdminStatus("Network error — try again.", "err");
    });
});
$("adminClearSitesBtn").addEventListener("click", function () {
  fetch("/api/sites", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ adminKey: adminKey, all: true })
  }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (res) {
      if (!res.ok) { setAdminStatus(res.d.error || "Could not clear sites.", "err"); return; }
      recommendedSites = [];
      renderSiteGrid($("siteFilter").value);
      setAdminStatus("All sites cleared.", "ok");
    });
});
$("adminLockBtn").addEventListener("click", function () {
  adminUnlocked = false;
  adminKey = "";
  localStorage.removeItem("watchroom-admin-key");
  updateAdminUi();
  renderSiteGrid($("siteFilter").value);
  setAdminStatus("Locked.", "");
});
document.addEventListener("click", function (ev) {
  var tools = $("hostTools");
  var bSites = $("browserSites");
  if (!tools || tools.classList.contains("hidden")) return;
  if (!tools.contains(ev.target) && ev.target !== bSites) {
    closeSitePicker();
  }
});

$("changeUrlBtn").addEventListener("click", function () {
  var url = $("changeUrl").value.trim();
  if (!url) return;
  if (url.indexOf("http://") !== 0 && url.indexOf("https://") !== 0) {
    url = "https://" + url;
    $("changeUrl").value = url;
  }
  closeSitePicker();
  setSource(url);
  sendHostState({ url: url, position: 0, playing: false });
});

// --- Chat + voice ---------------------------------------------------------
function myName() { return room && room.role === "host" ? "Host" : "Guest " + myId.slice(1, 5); }
function addChat(name, text) {
  var div = document.createElement("div");
  div.style.cssText = "background:rgba(0,0,0,.55);border-radius:10px;padding:6px 10px;width:fit-content;max-width:100%;text-shadow:0 1px 2px #000";
  var b = document.createElement("b"); b.textContent = name + ": ";
  div.appendChild(b);
  div.appendChild(document.createTextNode(text));
  $("chatList").appendChild(div);
  $("chatList").scrollTop = $("chatList").scrollHeight;
  if ($("chatPanel").classList.contains("hidden")) $("chatToggleBtn").textContent = "💬•";
}
function sendChat() {
  var text = $("chatInput").value.trim();
  if (!text || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: "chat", name: myName(), text: text }));
  $("chatInput").value = "";
}
$("chatSend").addEventListener("click", sendChat);
$("chatInput").addEventListener("keydown", function (e) { if (e.key === "Enter") sendChat(); });

var micStream = null, voicePeers = {}, voiceOn = false;
function voicePc(peerId, initiator) {
  if (voicePeers[peerId]) return voicePeers[peerId];
  var pc = new RTCPeerConnection(rtcConfig);
  voicePeers[peerId] = pc;
  if (micStream) micStream.getTracks().forEach(function (t) { pc.addTrack(t, micStream); });
  else pc.addTransceiver("audio", { direction: "recvonly" });
  pc.ontrack = function (e) {
    var a = document.createElement("audio");
    a.autoplay = true; a.srcObject = e.streams[0];
    $("voiceAudios").appendChild(a);
    a.play().catch(function () {});
  };
  pc.onicecandidate = function (e) {
    if (e.candidate) sendSignal({ kind: "v-ice", to: peerId, candidate: e.candidate });
  };
  if (initiator) {
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () {
      sendSignal({ kind: "v-offer", to: peerId, sdp: pc.localDescription });
    }).catch(function () {});
  }
  return pc;
}
function onVoiceSignal(d) {
  if (d.kind === "v-hello") { voicePc(d.from, true); }
  else if (d.kind === "v-offer" && d.to === myId) {
    var pc = voicePc(d.from, false);
    pc.setRemoteDescription(d.sdp).then(function () { return pc.createAnswer(); })
      .then(function (a) { return pc.setLocalDescription(a); })
      .then(function () { sendSignal({ kind: "v-answer", to: d.from, sdp: pc.localDescription }); })
      .catch(function () {});
  } else if (d.kind === "v-answer" && d.to === myId && voicePeers[d.from]) {
    voicePeers[d.from].setRemoteDescription(d.sdp).catch(function () {});
  } else if (d.kind === "v-ice" && d.to === myId && voicePeers[d.from] && d.candidate) {
    voicePeers[d.from].addIceCandidate(d.candidate).catch(function () {});
  }
}
$("micBtn").addEventListener("click", function () {
  if (micStream) {
    micStream.getTracks().forEach(function (t) { t.stop(); });
    micStream = null;
    $("micBtn").textContent = "🎙️";
    return;
  }
  navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
    micStream = stream;
    $("micBtn").textContent = "🔴";
    Object.keys(voicePeers).forEach(function (peerId) {
      var pc = voicePeers[peerId];
      stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () {
        sendSignal({ kind: "v-offer", to: peerId, sdp: pc.localDescription });
      }).catch(function () {});
    });
    sendSignal({ kind: "v-hello" });
  }).catch(function () {
    $("roomErr").textContent = "Mic blocked — allow microphone permission in your browser.";
  });
});
var voiceMuted = false;
$("voiceMuteBtn").addEventListener("click", function () {
  voiceMuted = !voiceMuted;
  document.querySelectorAll("#voiceAudios audio").forEach(function (a) { a.muted = voiceMuted; });
  $("voiceMuteBtn").textContent = voiceMuted ? "🔇" : "🔊";
});
function runCountdown(msLeft) {
  var overlay = $("countOverlay");
  overlay.classList.remove("hidden");
  var end = Date.now() + msLeft;
  var tick = function () {
    var left = Math.ceil((end - Date.now()) / 1000);
    if (left > 0) {
      overlay.textContent = left;
      setTimeout(tick, 100);
    } else {
      overlay.textContent = "▶";
      if (room && room.role === "host") {
        var v = $("video");
        if (v && v.src) v.play().catch(function () {});
        if (ytPlayer && ytPlayer.playVideo) ytPlayer.playVideo();
        sendHostState({ playing: true });
      } else if (lastState) {
        applyState(Object.assign({}, lastState, { playing: true }));
      }
      setTimeout(function () { overlay.classList.add("hidden"); }, 600);
    }
  };
  tick();
}
$("countdownBtn").addEventListener("click", function () {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "countdown" }));
  $("hostDrawer").classList.add("hidden");
});
$("drawerBtn").addEventListener("click", function () {
  $("hostDrawer").classList.toggle("hidden");
});
$("drawerCloseBtn").addEventListener("click", function () {
  $("hostDrawer").classList.add("hidden");
});
document.addEventListener("click", function (e) {
  var d = $("hostDrawer");
  if (d.classList.contains("hidden")) return;
  if (!d.contains(e.target) && e.target !== $("drawerBtn")) d.classList.add("hidden");
});
$("chatCloseBtn").addEventListener("click", function () {
  $("chatPanel").classList.add("hidden");
});
$("chatToggleBtn").addEventListener("click", function () {
  $("chatPanel").classList.toggle("hidden");
  $("chatToggleBtn").textContent = "💬";
});


// --- Install as app (PWA) -------------------------------------------------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js?v=3").catch(function () {});
var installPrompt = null;
window.addEventListener("beforeinstallprompt", function (e) {
  e.preventDefault();
  installPrompt = e;
});
if (window.matchMedia("(display-mode: standalone)").matches || navigator.standalone) {
  $("installCard").classList.add("hidden");
}
$("installBtn").addEventListener("click", function () {
  if (installPrompt) {
    installPrompt.prompt();
    installPrompt.userChoice.then(function () { installPrompt = null; });
    return;
  }
  var hint = $("installHint");
  hint.classList.remove("hidden");
  var ua = navigator.userAgent;
  if (/iphone|ipad/i.test(ua)) {
    hint.textContent = "On iPhone: tap Share (⬆️) in Safari, then 'Add to Home Screen'.";
  } else if (/android/i.test(ua)) {
    hint.textContent = "On Android: tap the ⋮ menu in Chrome, then 'Install app' / 'Add to Home screen'.";
  } else {
    hint.textContent = "In Chrome/Edge: click the install icon in the address bar, or menu → 'Install Watch Room'.";
  }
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
