# WA Bot Panel

Movie + audio sticker + view-once WhatsApp bot, with a web pairing page and an admin panel
(channels auto-react). Runs on **port 3000**.

## Run
```
npm install
ADMIN_PASS=yourStrongPassword npm start      # needs ffmpeg installed for .saudio
```
- **Pair site (public, for users):** `http://localhost:3000/` — anyone enters their number, gets a code, links it. Many users at once.
- **Admin panel (you only):** `http://localhost:3000/admin` — password login.

Admin panel: list of paired users (remove / "show online" toggle per user, default OFF), channels auto-react, settings.

## Commands (prefix `.` — change in panel)
| Command | What |
|---|---|
| `.movie <name>` -> `.movie <n>` -> `.mdl <n>` | search, info, download |
| `.saudio` | send/reply a video = audio sticker |
| `.rstc ...` / `.unrstc` (owner) | react with stickers, see `.menu` |
| `.vv` (owner) | reply a view-once -> sends as normal media. `.vv <jid>` sends elsewhere |
| `.autovv here / <number> / off` (each user, own session only) | forward that user's incoming view-once |
| `.menu`, `.ping` | menu |

## Channel auto-react
Admin panel -> Channels -> paste the channel link -> Add (needs at least one paired number online). Every paired user's bot follows + subscribes, and reacts to every
**new** post (old posts are ignored). If a react fails because it isn't following, it follows and retries.
Detection is by live updates + a 40 s polling fallback.

## Env
`PORT` (3000), `MAX_SESSIONS` (50), `ADMIN_PASS` (default `admin123` — change it!), `MOVIE_API`.
Data: `data/config.json`, WhatsApp sessions: `sessions/<number>/` (keep private).
