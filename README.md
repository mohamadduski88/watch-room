# Watch Room

Synced watch-party rooms with a Stremio companion addon. One Cloudflare
Worker, no build step, rooms are Durable Objects.

## What it does

- **Host creates a room** → gets a 6-character code.
- **Guests join with the code** (web link, no install) and watch in sync:
  when the host plays, pauses, or seeks, every guest follows automatically.
  A 4-second heartbeat keeps guests locked to the host's exact position.
- **Guest Stremio addon**: guests can instead install
  `https://<your-worker>/room/CODE/manifest.json` in Stremio. The room shows
  up as a catalog item and its stream is the host's video, ready to play.
- **Host Stremio addon** (private link, contains the host key): if the host
  watches in Stremio, Stremio reports their play/pause/seek to the room via
  the addon protocol's `player` resource, and web guests follow.

## The honest limit

Stremio addons **cannot remote-control another person's Stremio player**.
The addon protocol only lets an addon *receive* play/pause events
(`player` resource); the response is ignored by the client. So inside
Stremio a guest can start the host's stream right away (and seek to the
timestamp shown on the stream), but pause/seek sync only works in the
web room. That is a Stremio platform limit, not a missing feature here.

Also note: the host must provide a **direct video URL** (MP4, WebM, or
HLS `.m3u8`). A Stremio addon cannot see which stream the host picked in
another addon, so the room cannot magically mirror "whatever is playing"
without a URL. Use content you have the right to share.

## Deploy (free Cloudflare account)

```sh
npm install
npx wrangler login
npm run deploy
```

Wrangler prints your URL, e.g. `https://watch-room.<you>.workers.dev`.
Open it, create a room, share the code/link.

Durable Objects with SQLite storage are available on the Workers free plan.

## Test locally

```sh
npm install
npm run dev     # terminal 1 — http://127.0.0.1:8787
npm test        # terminal 2 — end-to-end checks (sync, addon routes, host key)
```

## How sync works

- Room state: `{ title, url, playing, position, sampledAt }`. Position is
  extrapolated from the sample time, so late joiners land at the host's
  current moment, not at 0.
- Host browser (or host Stremio via player events) sends state changes;
  the Durable Object broadcasts them to all guest WebSockets.
- Guests seek if they drift more than 1.5s from the host, play/pause with
  the host, and resync on reconnect.
- Only the host key can control a room. It is stored hashed (SHA-256).
  Never share the host addon link.
- Rooms expire after 24h idle.
