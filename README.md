# My Way · Backend

Task API behind the **My Way** stories, built with Node.js, Express 5 and PostgreSQL. Story 02 and the Story 07 end-to-end test use the public API, and Story 04 uses the private one.

- Live demo and articles: [my-way.company](https://my-way.company/)
- Front-end: [myway-stories-frontend](https://github.com/my-way-company/myway-stories-frontend)
- Questions: [contact us](mailto:marin@my-way.company)

## Requirements

- Git, or the ZIP download from GitHub
- Docker (runs PostgreSQL)
- Node.js 26.5 or newer

The commands are for a Linux or macOS terminal. On Windows, use WSL.

## How it runs

```mermaid
flowchart LR
  client["Host: curl or browser"]
  backend["Host: backend, Node.js (npm run dev-watch)<br/>listens :8080 on all interfaces"]
  postgres["Container: myway-postgres (postgres:18)<br/>listens :5432, published as localhost:5432"]

  client -->|"http://localhost:8080"| backend
  backend -->|"localhost:5432 (PG_HOST, PG_PORT in app/.env)"| postgres

  classDef docker stroke-dasharray: 6 4
  class postgres docker
```

Containers (dashed) run in Docker; the rest runs directly on your machine. [Story 02](https://github.com/my-way-company/myway-stories-frontend#story-02-tasks-through-the-backend-api) in myway-stories-frontend adds the nginx container `myway-stories` on port 8000 in front of the backend; its README shows the whole picture.

## 1. Download

```sh
git clone https://github.com/my-way-company/myway-stories-backend myway-stories-backend
cd myway-stories-backend
```

With the ZIP download, unpack it, rename the folder to `myway-stories-backend` and change into it.

## What is inside

```text
app/
├── src/
│   ├── server.js            entry point
│   ├── app-express.js       middleware and routes
│   ├── config/              configuration (env.js) and routes
│   ├── app-core/            database, errors, logging, middleware, shutdown
│   └── components/task/     task API: routes, controller, service, DAO, validators
├── test/                    unit/, integration/, load/
├── db/                      model.sql (roles, database, schema and table), check.sh (schema check)
├── deploy.sh                replaces the running container, restores the previous one on failure
├── watcher.js               restarts the server on changes (npm run dev-watch)
├── package.json, package-lock.json
├── .env.example             configuration
└── .envs.example            secrets (PG_PASSWORD)
Dockerfile, .dockerignore    production image
.gitlab-ci.yml               the pipeline: test, scan, publish
```

## 2. Start PostgreSQL

```sh
docker run --detach --name myway-postgres --env POSTGRES_PASSWORD=postgres --publish 5432:5432 postgres:18
until docker exec myway-postgres pg_isready -q -h 127.0.0.1 -U postgres; do echo 'PostgreSQL is starting, retrying...'; sleep 1; done; echo 'PostgreSQL is ready.'
```

The second command waits until PostgreSQL accepts connections; the first start usually takes a few seconds. `postgres` is the local admin password; the application does not use it. If port 5432 is taken, use `--publish 5433:5432` and later `PG_PORT=5433`.

## 3. Create the database

```sh
docker exec --interactive myway-postgres psql -X -U postgres -d postgres -v database=myway < app/db/model.sql
docker exec --interactive --tty myway-postgres psql -U postgres -c '\password myway_user_1'
```

The first command creates the roles, the `myway` database, the `stories` schema and the `task` table. The second asks twice for a new password for the application role `myway_user_1`; you need it in step 4.

## 4. Configure

```sh
cd app
cp .env.example .env
cp .envs.example .envs
```

In `.env`, change:

```ini
PG_USER=myway_user_1
PG_SCHEMA=stories
PG_DATABASE=myway
```

In `.envs`, set the password from step 3:

```ini
PG_PASSWORD=your-password
```

Leave the other values as they are. The API listens on `PORT=8080`, and `ALLOW_URL=http://localhost:8000` lets Story 02 call it through nginx.

## 5. Install and start

```sh
npm install
npm run dev-watch
```

The watcher restarts the server when you change a source file. Stop it with `Ctrl+C`. Keep it running for Story 02 and the Story 07 end-to-end test; Story 02 needs the IP address from `ADDR=` in the backend's start log line.

## 6. Try it

In a second terminal:

```sh
curl http://localhost:8080/ready
curl -X POST http://localhost:8080/api/v1/tasks -H 'Content-Type: application/json' -d '{"title":"First task"}'
curl http://localhost:8080/api/v1/tasks
```

`/ready` returns `{"status":"ok"}` when the database is reachable.

## 7. Tests

From `app/`:

```sh
npm run check        # syntax of all .js files
npm run test:unit    # unit tests, no database needed
TARGET_URL=http://127.0.0.1:8080/api/v1/tasks DURATION_SECONDS=10 npm run test:load   # load test, API must be running
```

The integration tests in `test/integration/` expect a separate test database. The script in the next step sets one up.

## 8. Production image

From the `myway-stories-backend` folder, with Docker only:

```sh
./app/test/test-run.sh                     # builds the production image and tests it with its own PostgreSQL
./app/test/test-run.sh --deploy-flow-only  # deploy and rollback logic with a simulated docker
```

`app/deploy.sh` defines `deploy_start_production`. It checks the configuration and the database with the new image, then replaces the running container and restores the previous one if the new one does not become healthy. The caller gives it a `remove_container` function, seven arguments (container, image, folder with `.env` and `.envs`, network, container IP, memory, CPUs) and the remaining `docker run` options:

```bash
set -euo pipefail
source app/deploy.sh
remove_container() { ! docker container inspect "$1" >/dev/null 2>&1 || docker rm --force "$1" >/dev/null; }
deploy_start_production myway-backend my-backend:1 "$PWD/app" myway-net 172.30.0.10 512m 1 \
  --detach --init --name myway-backend --network myway-net --ip 172.30.0.10
```

Before that call, build the image (`docker build -t my-backend:1 .`), create the network (`docker network create --subnet 172.30.0.0/24 myway-net`), connect the database to it (`docker network connect myway-net myway-postgres`) and set `PG_HOST=myway-postgres` in `app/.env`.

The `scan_image` job in `.gitlab-ci.yml` clones the `infra_security-scanner` project from the same GitLab group.

## API

| Method and path                            | Purpose                                                                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                              | The process is alive                                                                                                                                                                          |
| `GET /ready`                               | The database is reachable                                                                                                                                                                     |
| `GET`, `POST /api/v1/tasks`                | List and create public tasks                                                                                                                                                                  |
| `GET`, `PATCH`, `DELETE /api/v1/tasks/:id` | Read, change and delete one task                                                                                                                                                              |
| `/api/v1/story-04/tasks`                   | Same, but private: only with a verified user id from the trusted proxy ([Story 06](https://github.com/my-way-company/myway-stories-frontend#story-06-the-bff-session-layer-in-nginx-and-njs)) |

## Stop and clean up

Stop the backend with `Ctrl+C` in its terminal. Then, from the `myway-stories-backend` folder:

```sh
docker rm --force myway-postgres  # delete the container and all data
docker image rm postgres:18       # delete the image; skip it if other containers use it
rm -rf app/node_modules           # the packages from npm install
```

To keep the data, run `docker stop myway-postgres` instead and start the database again later with `docker start myway-postgres`.

---

## License

MIT. See [LICENSE](LICENSE).

```text
  ███╗   ███╗██╗   ██╗   ██╗    ██╗ █████╗ ██╗   ██╗
  ████╗ ████║╚██╗ ██╔╝   ██║    ██║██╔══██╗╚██╗ ██╔╝
  ██╔████╔██║ ╚████╔╝    ██║ █╗ ██║███████║ ╚████╔╝
  ██║╚██╔╝██║  ╚██╔╝     ██║███╗██║██╔══██║  ╚██╔╝    ┌─┐┌─┐┌┬┐┌─┐┌─┐┌┐┌┬ ┬
  ██║ ╚═╝ ██║   ██║      ╚███╔███╔╝██║  ██║   ██║     │  │ ││││├─┘├─┤│││└┬┘
  ╚═╝     ╚═╝   ╚═╝       ╚══╝╚══╝ ╚═╝  ╚═╝   ╚═╝     └─┘└─┘┴ ┴┴  ┴ ┴┘└┘ ┴
```
