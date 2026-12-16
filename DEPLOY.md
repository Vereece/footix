# Hosting Footix on Render

Footix is one Node server with a SQLite file, so it runs as a single Render web service with a persistent disk.

## Before you start
- Put the project in a **private** GitHub repo. It contains `data/my-bets.csv` (your bets), which should not be public. `.gitignore` already keeps `.env`, databases and zips out.
- Do not commit your `.env`. Keys go into Render's dashboard instead.

## Steps
1. Push the folder to GitHub.
2. Render dashboard > **New > Blueprint** > pick the repo. Render reads `render.yaml` and creates the web service, a 1 GB disk and the settings.
3. When asked, fill in the two secrets:
   - `ACCESS_PASSWORD`: a long password. The site asks for it in the browser (any user name works). Without it the app refuses to start on Render.
   - `FOOTBALL_DATA_KEY`: your football-data.org key.
4. Deploy. Open the Render URL, enter the password, check the Learning tab shows your bets and the Parlays tab builds.

## Things to know
- **The disk needs a paid plan.** `render.yaml` uses `starter`. On the free plan there is no disk, so the database is wiped on every deploy and restart (your bets reload from the CSV, but saved predictions and learning are lost). Check Render's current pricing.
- **One instance only.** SQLite is a single file, so do not scale to more than one instance.
- **Back up the database.** It lives at `/var/data/footix.db`. Render disks have snapshots, but download a copy now and then.
- **Same free API key.** The hosted server uses one football-data key, so open the Parlays tab only when you need a slate. Subscribers should never use this app: they get the separate frontend.
- **Health check.** `/healthz` answers without a password so Render can tell the app is up.
- **Wrong passwords.** 10 wrong tries from one address locks that address for 15 minutes.

## Run it on your own computer as before
`node server.js` (Node 22.5 or newer). With no `PORT` set it only listens on your computer and needs no password.
