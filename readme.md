# YaBooks Core

An easily extendable ERP system for businesses of any size.

YaBooks Core is the backend/server component of YaBooks. It's a Node.js (Express) application that also ships as a desktop app (via Electron), and exposes a JSON API secured with JWT authentication and Casbin-based authorization, with auto-generated Swagger/OpenAPI documentation.

## Prerequisites

- [Node.js](https://nodejs.org/) 22+ and npm
- A MongoDB instance (local, Docker, or hosted — e.g. MongoDB Atlas)
- Git

## Getting the code

```bash
git clone https://github.com/Yabooks/yabooks-core.git
cd yabooks-core
```

## Configuration

The server is configured through environment variables (loaded via `dotenv`). Create a `.env` file in the project root:

```env
# Port the server listens on (a random free port if not set)
PORT=3000

# Optional: network interface to listen on, e.g. 127.0.0.1 to only accept local connections (default: all interfaces)
HOST=

# MongoDB connection string (alternatively: mongo_user, mongo_pass, mongo_host and mongo_port)
MONGODB_URI=mongodb://localhost:27017/yabooks

# Secret used to sign/verify JWTs; without it, a random one is used and everybody is signed out on every restart
# Has to be replaced by a random value, e.g. created by `openssl rand -hex 32`; the server refuses to start with the example
JWT_SECRET=change-this-to-a-long-random-string

# Optional: public url the server is reached at, e.g. https://books.example.com; required behind a reverse proxy that
# changes the Host header, as requests from other sites authenticated by the session cookie are refused
base_url=

# Optional: set behind a reverse proxy (e.g. to 1 for one proxy), so that client ip addresses are taken from the
# X-Forwarded-For header, e.g. for limiting failed sign-in attempts per ip address
TRUST_PROXY=

# Optional: set to true on additional instances sharing the database of a primary instance (default: false)
is_secondary_instance=false

# Optional: maximum duration of a database read in milliseconds, after which it is aborted (default: 120000, 0 for none);
# reads of a request are also aborted as soon as its client disconnects
MONGODB_MAX_TIME_MS=

# Optional: directory that apps installed from packages or the marketplace are extracted to (default: ./installed_apps)
installed_apps_dir=

# Optional: directory that files of documents, pictures and logos are stored in (default: ./data); back it up together
# with the database
persistent_data_dir=

# Optional: shell that installed apps are started with, and a command run in it before, e.g. to load nvm
shell=
shell_init=

# Optional: AI provider keys, only needed if you use the AI-powered features
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
```

The session duration, the log level and how long logs are kept are set in **Settings → General**. The environment variables
`session_duration` (e.g. `30d`), `LOG_LEVEL` (`debug`, `info`, `warn` or `error`) and `log_retention_days` take precedence
over these settings.

## Running as a server application (without Docker)

1. Install dependencies:

   ```bash
   npm install
   ```

2. Make sure a MongoDB instance is reachable at the connection string set in `MONGODB_URI`.

3. Start the server:

   ```bash
   npm run server
   ```

   This runs `node index.js`, which starts the Express server on the configured port.

4. On a new installation, [create the first administrator](#creating-the-first-administrator).

5. Once running, the application is available at `http://localhost:<PORT>`, and an interactive API documentation is available at `http://localhost:<PORT>/api/doc`.

6. To stop the server, press `Ctrl+C`.

### Running in the background (optional)

For a persistent, production-style deployment without Docker, use a process manager such as [PM2](https://pm2.keymetrics.io/):

```bash
npm install -g pm2
pm2 start index.js --name yabooks-core
pm2 save
```

---

## Running as a server application (with Docker)

### Option A: Docker alone (with an external/existing MongoDB)

```bash
docker build -t yabooks-core .

docker run -d \
  --name yabooks-core \
  -p 3000:3000 \
  -e PORT=3000 \
  -e MONGODB_URI="mongodb://host.docker.internal:27017/yabooks" \
  -e JWT_SECRET="change-this-to-a-long-random-string" \
  -v yabooks-data:/app/data \
  -v yabooks-apps:/app/installed_apps \
  yabooks-core
```

The volumes keep the files of documents (`/app/data`) and installed apps (`/app/installed_apps`). Without them, these are
lost once the container is replaced, e.g. by an update.

Replace the value of `JWT_SECRET` by a random one, e.g. created by `openssl rand -hex 32`; the server refuses to start with
the example shown here and below.

### Option B: Docker Compose (app + MongoDB together)

Add a `docker-compose.yml` at the project root:

```yaml
services:
  app:
    build: .
    container_name: yabooks-core
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      PORT: 3000
      MONGODB_URI: mongodb://mongo:27017/yabooks
      JWT_SECRET: change-this-to-a-long-random-string
    volumes:
      - app-data:/app/data
      - installed-apps:/app/installed_apps
    depends_on:
      - mongo

  mongo:
    image: mongo:7
    container_name: yabooks-mongo
    restart: unless-stopped
    volumes:
      - mongo-data:/data/db

volumes:
  app-data:
  installed-apps:
  mongo-data:
```

MongoDB runs without a password here, so its port is deliberately not published: only the app can reach it.

Then start everything with:

```bash
docker compose up -d --build
```

The app will be reachable at `http://localhost:3000`, with Swagger docs at `http://localhost:3000/api/doc`. On a new installation, [create the first administrator](#creating-the-first-administrator).

---

## Creating the first administrator

A new server installation has no users. Create the first one from the project root (the command uses the same `.env`) and
**restart the server afterwards**, so that it reads the new permissions. Further users are then created in
**Settings → Users**.

```bash
ADMIN_EMAIL="admin@example.com" ADMIN_PASSWORD="a-long-password" node -e '
require("dotenv").config();
const bcrypt = require("bcrypt"), { User } = require("./models/user.js"), casbin = require("./services/casbin.js");
(async () =>
{
    const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
    const user = await User.create({ email, password_hash: await bcrypt.hash(password, 12) });
    await (await casbin.getEnforcer()).addRoleForUser(casbin.subjectOfUser(user._id), casbin.ADMIN_ROLE, "*");
    console.log("created", email);
})().catch(console.error).finally(() => process.exit());'
```

With Docker, run the same command in the container by putting
`docker exec -e ADMIN_EMAIL="…" -e ADMIN_PASSWORD="…" yabooks-core` in front of `node -e '…'`, and then `docker restart yabooks-core`. The
password remains in the history of your shell, so change it in your profile.

## Updating

Back up the database and `persistent_data_dir` first. Then get the new version (`git pull`), run `npm install` and restart
the server, or run `docker compose up -d --build`.

---

After updating, `node scripts/check-data.js` lists inconsistent records stored by earlier versions, e.g. postings that do not balance. It uses the same `MONGODB_URI` as the server and only reads from the database.

## Running the tests

```bash
npm test
```

The tests start an in-memory MongoDB (downloaded on the first run) and the server itself (`node index.js`), and test the general ledger, tax, cost accounting, consolidation, permission and app endpoints through the API; no `.env` or MongoDB instance is needed. Set `YABOOKS_TEST_VERBOSE=1` to see the server output.

## Desktop mode

YaBooks Core can also run with certain limitations as an Electron desktop app instead of a server:

```bash
npm run desktop
```

## Start commands of apps

Apps running on the server are started with the command `auto_start_command` in the directory `install_path`. As this allows
running anything on the server, apps cannot change these fields themselves: if an app sends them with
`PATCH /api/v1/apps/{id}`, they are stored separately as `requested_executable`, and every active administrator gets a task.

* The response contains the state of the request as `executable`: `pending`, `approved` (already in use) or `rejected`. An app
  may send the same values on every start; administrators are only asked once.
* The first administrator to approve or reject the request on the apps page decides for
  everyone, and the tasks of all others are removed. After an approval, the app is (re)started with the new command.
* Only administrators themselves may decide, not apps, even if they have the administrator role
  (`POST /api/v1/apps/executable-requests/{id}`).

An app with the administrator role can still do everything else an administrator can, e.g. create users. Only assign it to
apps you trust completely. See `services/app-executable.js` for how it works.

## Consolidated balances

A business can consolidate other businesses of the same installation. Consolidation entries are recorded in an alternate
ledger (e.g. `Group`), and `GET /api/v1/businesses/{id}/consolidated-balances/{alternate_ledger}` sums up all businesses on
request. See the help page at `/manuals/consolidation.en` (German: `/manuals/consolidation.de`) for how to use it, the tag
*consolidation* of the API documentation for the endpoints, and `services/consolidation.js` for how it works.

Some changes, e.g. unlocking a consolidated subsidiary, are answered with status 409 and a list of `warnings`. After asking
the user, repeat the request with the query parameter `force=true`.

## Help pages

The user manual is written in Markdown in `assets/manuals/<page>.<language>.md`, with its screenshots in
`assets/manuals/screenshots/<language>/`. It is shown at `/manuals/<page>.<language>` (e.g. `/manuals/index.en`) and
reachable through **Help** in the main menu bar.

## License

Licensed under the [EUPL-1.2](LICENSE).
