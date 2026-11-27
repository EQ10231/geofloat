# GeoFloat Online

A geography hot-potato party game. Six animals hang from balloons around an electric gun;
name a place that fits the prompt before it zaps you.

This folder is the whole online game:

| File | What it is |
|---|---|
| `server.js` | The game server. Runs every match (turn timer, prompts, answer checking, bots, ratings, chat) and serves the page. |
| `shared.js` | Place data, prompts and answer checking used by the server. Generated from the page; do not edit by hand. |
| `public/index.html` | The game page players open in a browser. |
| `package.json` | Tells Node what to install (`ws`) and how to start. |

## Run it on your own computer

1. Install Node.js 18 or newer from https://nodejs.org
2. In this folder, run:

   ```
   npm install
   npm start
   ```

3. Open http://localhost:3000 in a browser. Open it in a second window to be a second player.

Friends on the same Wi-Fi can join at `http://YOUR-COMPUTER-IP:3000`.

## Put it on the internet (Render, free tier)

1. Make a free account at https://github.com and create a new repository. Upload everything in this folder
   (not the `node_modules` or `data` folders).
2. Make a free account at https://render.com and choose **New > Web Service**. Connect the GitHub repository.
3. Settings:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free**
4. Press **Create Web Service**. After a few minutes Render gives you an address like
   `https://geofloat-xxxx.onrender.com`. That address is the game. Share it.

Any host that runs Node and allows WebSockets works the same way (Railway, Fly.io, a VPS).
The server listens on the `PORT` environment variable, which these hosts set for you.

### Things to know about the free tier

- The server goes to sleep after about 15 minutes with nobody on it. The first visit after that takes
  up to a minute to wake it.
- Ratings are saved in `data/accounts.json`. On the free tier that file is wiped whenever the server
  restarts or redeploys, so everyone goes back to 1000. To keep ratings, add a persistent disk
  (a paid Render feature) and set the environment variable `DATA_DIR` to the disk's mount path,
  for example `/var/data`.

## How online play works

- **Ranked / Play**: you are put in an open lobby for that mode. Other people who press the same
  button in the next few seconds join the same lobby. Seats nobody takes are filled by bots, so a
  game always starts. Ranked lobbies only mix players within about 350 rating of each other.
- **Hosted room**: Host room gives a 4-digit code. Friends press Join and type the code. The host
  presses Start game. A hosted room needs at least 2 players and has no bots unless the host turns Bots on in the lobby; the host can also set the maximum number of players (2 to 6), which bots fill up to. Hosted and Play games do not change rating, and hosted games pay no tokens.
  Ranked and Play lobbies show a code too, and a friend can use it while the lobby still has a free seat.
- **Rating** uses an Elo-style formula against all five other seats. Leaving a ranked game counts as
  falling at that moment: your place is the number of players still floating.
- **Accounts** are anonymous: the browser keeps a secret key and the server stores rating and stats
  against it. Clearing browser data, or using another device, starts a new account.
- Tokens, the shop and cosmetics are stored in the browser only.

## Not built yet

- Sign-in accounts that follow you between devices.
- Rejoining a game after a disconnect (a dropped player falls out of that game).
- Reporting, muting or filtering in chat. Chat is unmoderated, so only share the address with people you trust.
- Running more than one server at once. Everything is held in one server's memory.
