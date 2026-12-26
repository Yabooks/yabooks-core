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

# Optional: AI provider keys, only needed if you use the AI-powered features
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
```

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

4. Once running, the application is available at `http://localhost:<PORT>`, and an interactive API documentation is available at `http://localhost:<PORT>/api/doc`.

5. To stop the server, press `Ctrl+C`.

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
  yabooks-core
```

### Option B: Docker Compose (app + MongoDB together)

Add a `docker-compose.yml` at the project root:

```yaml
version: "3.8"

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
    depends_on:
      - mongo

  mongo:
    image: mongo:7
    container_name: yabooks-mongo
    restart: unless-stopped
    volumes:
      - mongo-data:/data/db
    ports:
      - "27017:27017"

volumes:
  mongo-data:
```

Then start everything with:

```bash
docker compose up -d --build
```

The app will be reachable at `http://localhost:3000`, with Swagger docs at `http://localhost:3000/api/doc`.

---

## Running the tests

```bash
npm test
```

The tests start an in-memory MongoDB (downloaded on the first run) and the server itself (`node index.js`), and test the general ledger, tax, cost accounting and consolidation endpoints through the API; no `.env` or MongoDB instance is needed. Set `YABOOKS_TEST_VERBOSE=1` to see the server output.

## Desktop mode

YaBooks Core can also run with certain limitations as an Electron desktop app instead of a server:

```bash
npm run desktop
```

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
