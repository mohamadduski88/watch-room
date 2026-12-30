// End-to-end test against `wrangler dev` (default http://127.0.0.1:8787).
// Usage: npm run dev   (in one terminal)   then   npm test
const BASE = process.env.BASE || "http://127.0.0.1:8787";
let failures = 0;
function check(name, cond, extra = "") {
  console.log((cond ? "PASS " : "FAIL ") + name + (extra ? " — " + extra : ""));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 0. Page scripts must parse (a template-literal escaping bug once killed
// every button on the home page while API tests still passed).
for (const page of ["/", "/configure"]) {
  const html = await (await fetch(BASE + page)).text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  let ok = scripts.length > 0;
  for (const s of scripts) { try { new Function(s); } catch { ok = false; } }
  check(`page ${page} script syntax valid`, ok);
}

// 1. Create room
const createRes = await fetch(BASE + "/api/rooms", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    title: "Big Buck Bunny",
    url: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
  }),
});
const room = await createRes.json();
check("create room", createRes.ok && /^[A-Z0-9]{6}$/.test(room.code), JSON.stringify(room));
const { code, hostKey } = room;

// 2. Bad URL rejected
const badRes = await fetch(BASE + "/api/rooms", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: "x", url: "not-a-url" }),
});
check("bad video URL rejected", badRes.status === 400);

// 3. Guest Stremio manifest / catalog / meta / stream
const manifest = await (await fetch(`${BASE}/room/${code}/manifest.json`)).json();
check("guest manifest", manifest.name.includes(code) &&
  manifest.resources.some((r) => r.name === "stream") &&
  !manifest.resources.some((r) => r.name === "player"));
const catalog = await (await fetch(`${BASE}/room/${code}/catalog/movie/watchroom.json`)).json();
check("catalog has room item", catalog.metas?.[0]?.id === "watchroom:" + code);
const meta = await (await fetch(`${BASE}/room/${code}/meta/movie/watchroom%3A${code}.json`)).json();
check("meta", meta.meta?.name === "Big Buck Bunny");
const stream = await (await fetch(`${BASE}/room/${code}/stream/movie/watchroom%3A${code}.json`)).json();
check("stream returns host URL", stream.streams?.[0]?.url?.endsWith("BigBuckBunny.mp4"));

// 4. Host manifest declares player resource
const hostManifest = await (await fetch(`${BASE}/host/${code}/${hostKey}/manifest.json`)).json();
check("host manifest has player resource",
  hostManifest.resources.some((r) => r.name === "player"));

// 5. WebSocket sync: guest receives host play/pause
function connectWs(qs) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + `/api/rooms/${code}/ws?${qs}`);
    const messages = [];
    ws.addEventListener("message", (ev) => messages.push(JSON.parse(ev.data)));
    ws.addEventListener("open", () => resolve({ ws, messages }));
    ws.addEventListener("error", reject);
  });
}
const guest = await connectWs("role=guest");
const host = await connectWs("role=host&key=" + hostKey);
await sleep(300);
check("guest got initial state", guest.messages.some((m) => m.type === "state"));

host.ws.send(JSON.stringify({ type: "host-state", playing: true, position: 42 }));
await sleep(300);
const playMsg = guest.messages.filter((m) => m.type === "state").at(-1);
check("guest sees host playing at ~42s",
  playMsg.state.playing === true && playMsg.state.position >= 42 && playMsg.state.position < 44,
  JSON.stringify(playMsg.state));

host.ws.send(JSON.stringify({ type: "host-state", playing: false, position: 50 }));
await sleep(300);
const pauseMsg = guest.messages.filter((m) => m.type === "state").at(-1);
check("guest sees host paused at 50s",
  pauseMsg.state.playing === false && pauseMsg.state.position === 50);

// 6. Guest cannot control the room
guest.ws.send(JSON.stringify({ type: "host-state", playing: true, position: 999 }));
await sleep(300);
let state = (await (await fetch(`${BASE}/api/rooms/${code}`)).json()).state;
check("guest control attempt ignored", state.playing === false && state.position === 50);

// 7. Stremio host player event drives the room (host paused in Stremio at 65s)
const playerRes = await fetch(
  `${BASE}/host/${code}/${hostKey}/player/movie/tt1254207/action=pause&currentTime=65000&duration=596000.json`
);
check("player event accepted", playerRes.ok);
await sleep(200);
state = (await (await fetch(`${BASE}/api/rooms/${code}`)).json()).state;
check("room follows Stremio host pause", state.playing === false && state.position === 65,
  JSON.stringify(state));

// 8. Wrong host key cannot drive the room
await fetch(`${BASE}/host/${code}/wrongkey/player/movie/tt1254207/action=start&currentTime=0.json`);
await sleep(200);
state = (await (await fetch(`${BASE}/api/rooms/${code}`)).json()).state;
check("wrong host key ignored", state.playing === false && state.position === 65);

// 8b. Install-once addon: root manifest is configurable, /configure serves
const rootManifest = await (await fetch(`${BASE}/manifest.json`)).json();
check("root manifest configurable + home catalog row",
  rootManifest.behaviorHints?.configurable === true &&
  rootManifest.catalogs?.[0]?.id === "watchroom-home");
const homeCatalog = await (await fetch(`${BASE}/catalog/movie/watchroom-home.json`)).json();
check("home row has Create + Enter code items",
  homeCatalog.metas?.some((m) => m.id === "watchroom:create") &&
  homeCatalog.metas?.some((m) => m.id === "watchroom:join"));
const createStream = await (await fetch(`${BASE}/stream/movie/watchroom%3Acreate.json`)).json();
const codeMatch = (createStream.streams?.[0]?.title || "").match(/room code: ([A-Z0-9]{6})/);
check("create item auto-creates room, code in stream list", !!codeMatch,
  createStream.streams?.[0]?.title || "");
if (codeMatch) {
  const autoState = await fetch(`${BASE}/api/rooms/${codeMatch[1]}`);
  check("auto-created room exists", autoState.ok);
  if (BASE.includes("127.0.0.1") || BASE.includes("localhost")) {
    // Live check skipped: this network rotates egress IPs per request, so
    // the per-device cache key legitimately changes between calls.
    const again = await (await fetch(`${BASE}/stream/movie/watchroom%3Acreate.json`)).json();
    check("same device keeps same code (10 min cache)",
      (again.streams?.[0]?.title || "").includes(codeMatch[1]));
  }
}
const joinStream = await (await fetch(`${BASE}/stream/movie/watchroom%3Ajoin.json`)).json();
check("join item opens enter-code page",
  (joinStream.streams?.[0]?.externalUrl || "").endsWith("/configure"));
const moviePageStreams = await (await fetch(`${BASE}/stream/movie/tt0111161.json`)).json();
check("Watch Room entries on every movie page",
  (moviePageStreams.streams || []).length === 2);
const configureRes = await fetch(`${BASE}/configure`);
const configureHtml = await configureRes.text();
check("configure page asks for room code",
  configureRes.ok && configureHtml.includes("Room code"));

// 8c. Room stream appears on the real title page only while host watches it
const titleStream = await (await fetch(
  `${BASE}/room/${code}/stream/movie/tt1254207.json`)).json();
check("stream on host's current title page",
  titleStream.streams?.[0]?.url?.endsWith("BigBuckBunny.mp4"));
const otherStream = await (await fetch(
  `${BASE}/room/${code}/stream/movie/tt9999999.json`)).json();
check("no stream on other titles", (otherStream.streams || []).length === 0);

// 8d. Screen-share signaling relay (guest hello -> host)
guest.ws.send(JSON.stringify({ type: "signal", data: { kind: "hello", from: "gtest" } }));
await sleep(300);
check("signal relayed guest -> host",
  host.messages.some((m) => m.type === "signal" && m.data?.kind === "hello"));
check("signal not echoed to sender",
  !guest.messages.some((m) => m.type === "signal"));

// 9. Unknown room 404s
const missing = await fetch(`${BASE}/api/rooms/ZZZZZZ`);
check("unknown room 404", missing.status === 404);

guest.ws.close();
host.ws.close();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL TESTS PASSED");
process.exit(failures ? 1 : 0);
