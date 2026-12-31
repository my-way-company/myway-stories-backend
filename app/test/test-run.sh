#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

PROJECT_NAME="my-way-backend"
DATABASE_NAME="test_db"
DATABASE_SCHEMA=stories
DATABASE_TABLE=task
LOAD_TEST_PATH=/api/v1/tasks
APP_CUSTOM_ENV=(
  --env TASK_PUBLIC_MAX_ROWS=1000
  --env TASK_LIST_MAX_ROWS=1000
)

POSTGRES_IMAGE="postgres:18.6"

SCRIPT_FOLDER="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_FOLDER="$(cd -- "$SCRIPT_FOLDER/../.." && pwd)"
SRC_FOLDER="$PROJECT_FOLDER/app/src"
TEST_FOLDER="$PROJECT_FOLDER/app/test"

WATCHER_FILE="$PROJECT_FOLDER/app/watcher.js"
DATABASE_MODEL_FILE="$PROJECT_FOLDER/app/db/model.sql"
APPLICATION_IMAGE="$(sed -n 's/^ARG IMAGE_NODE=//p' "$PROJECT_FOLDER/Dockerfile")"

# shellcheck source=../db/check.sh
source "$PROJECT_FOLDER/app/db/check.sh"
# shellcheck source=../deploy.sh
source "$PROJECT_FOLDER/app/deploy.sh"
DATABASE_USER="$MODEL_RUNTIME_ROLE"
DATABASE_PASSWORD="$PROJECT_NAME-test-password-not-secret"
PORT=7777

LOAD_TEST_CONCURRENT_CONNECTIONS=20
LOAD_TEST_DURATION_SECONDS=60
LOAD_TEST_REQUEST_TIMEOUT_MS=5000
LOAD_TEST_MIN_REQUESTS_PER_SECOND=1
LOAD_TEST_MAX_P95_LATENCY_MS=5000
LOAD_TEST_TARGET_URL="http://$PROJECT_NAME-api:$PORT$LOAD_TEST_PATH"
TEST_PRODUCTION_IMAGE_ARCHIVE="${TEST_PRODUCTION_IMAGE_ARCHIVE:-}"

RUN_ID="${BASHPID}-${RANDOM}"
TEST_IMAGE="$PROJECT_NAME-test-${RUN_ID}:latest"
PRODUCTION_IMAGE="$PROJECT_NAME-prod-${RUN_ID}:latest"
TEST_NETWORK="$PROJECT_NAME-network-${RUN_ID}"
TEST_DATABASE_CONTAINER="$PROJECT_NAME-db-${RUN_ID}"
MODEL_CHECK_REFERENCE_CONTAINER="${TEST_DATABASE_CONTAINER}-model-check"
TEST_APPLICATION_CONTAINER="$PROJECT_NAME-app-${RUN_ID}"
LOAD_TEST_CONTAINER="$PROJECT_NAME-load-${RUN_ID}"
INTEGRATION_CONTAINER="$PROJECT_NAME-integration-${RUN_ID}"
CONTAINER_START_DURATION_SECONDS=45
CONTAINER_STOP_TIMEOUT_SECONDS=15
ENV_FOLDER=''
ARCHIVE_STARTED=0

app_env=(
  --env 'ALLOW_URL=http://example.test'
  --env 'AUTH_TRUSTED_PROXY_IP=127.0.0.1,::1'
  --env "APP_NAME=$PROJECT_NAME"
  --env APP_ENV=production
  --env LOG_LEVEL=silent
  --env NODE_ENV=production
  --env MAX_ERROR_CAUSE_DEPTH=3
  --env MAX_ACTIVE_REQUESTS=64
  "${APP_CUSTOM_ENV[@]}"
  --env MEMORY_LOG_INTERVAL_MS=60000
  --env MEMORY_RSS_WARN_LIMIT_MB=1024
  --env "PORT=$PORT"
  --env RESPONSETIME_DURATION_MS=5000
  --env SHUTDOWN_TIMEOUT_MS=5000
  --env EXPRESS_JSON_LIMIT=16kb
  --env PG_HOST=database
  --env PG_PORT=5432
  --env "PG_SCHEMA=$DATABASE_SCHEMA"
  --env "PG_DATABASE=$DATABASE_NAME"
  --env "PG_USER=$DATABASE_USER"
  --env "PG_PASSWORD=$DATABASE_PASSWORD"
  --env PG_CONNECTION_TIMEOUT_MS=2000
  --env PG_POOL_HEALTH_INTERVAL_MS=60000
  --env PG_QUERY_TIMEOUT_MS=5000
  --env PG_STATEMENT_TIMEOUT_MS=5000
)

cleanup() {
  local exit_status=$? cleanup_failed=0 name remaining=()
  trap - EXIT
  step_finish "$exit_status"
  if docker info >/dev/null 2>&1; then
    for name in "$TEST_APPLICATION_CONTAINER" "$TEST_DATABASE_CONTAINER" "$MODEL_CHECK_REFERENCE_CONTAINER" \
      "$LOAD_TEST_CONTAINER" "$INTEGRATION_CONTAINER"; do
      if docker container inspect "$name" >/dev/null 2>&1 && ! docker rm --force --volumes "$name" >/dev/null 2>&1; then
        cleanup_failed=1
        remaining+=("$name (container)")
      fi
    done
    if docker network inspect "$TEST_NETWORK" >/dev/null 2>&1 && ! docker network rm "$TEST_NETWORK" >/dev/null 2>&1; then
      cleanup_failed=1
      remaining+=("$TEST_NETWORK (network)")
    fi
    for name in "$TEST_IMAGE" "$PRODUCTION_IMAGE"; do
      if docker image inspect "$name" >/dev/null 2>&1 && ! docker image rm "$name" >/dev/null 2>&1; then
        cleanup_failed=1
        remaining+=("$name (image)")
      fi
    done
  else
    printf '%s\n' 'Docker daemon is not available; cleanup of Docker artifacts was not confirmed.' >&2
    cleanup_failed=1
    remaining+=("Docker containers, network and images whose names contain $RUN_ID")
  fi
  if [[ -n "$ENV_FOLDER" ]] && ! rm -rf -- "$ENV_FOLDER"; then
    cleanup_failed=1
    remaining+=("$ENV_FOLDER (directory)")
  fi
  if ((cleanup_failed)); then
    printf '%s\n' 'WARNING: some test artifacts could not be removed; check Docker resources.' >&2
  fi
  step_table "$exit_status"
  if ((cleanup_failed)); then
    printf '%s\n' 'Delete the remaining test artifacts:' >&2
    printf '  %s\n' "${remaining[@]}" >&2
  elif ((ARCHIVE_STARTED)); then
    printf '%s\n' 'All Docker test resources were removed.'
  else
    printf '%s\n' 'All test artifacts were removed: nothing to delete.'
  fi
  if ((ARCHIVE_STARTED)); then
    if ((exit_status == 0)); then
      printf '%s\n' 'Production image archive remains for the security scan; delete it afterwards:'
    else
      printf '%s\n' 'Production image archive may be incomplete; delete it:'
    fi
    printf '  rm -f -- %q %q\n' "$TEST_PRODUCTION_IMAGE_ARCHIVE" "${TEST_PRODUCTION_IMAGE_ARCHIVE}.ref"
  fi
  exit "$exit_status"
}

wait_for_database() {
  local wait_container_ref="$1" attempt
  for ((attempt = 1; attempt <= CONTAINER_START_DURATION_SECONDS; attempt++)); do
    [[ "$(docker inspect --format '{{.State.Running}}' "$wait_container_ref" 2>/dev/null || :)" == true ]] || break
    if [[ "$(docker exec "$wait_container_ref" cat /proc/1/comm 2>/dev/null || :)" == postgres ]] \
      && docker exec "$wait_container_ref" pg_isready --username=postgres >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  printf 'DB container "%s" is not ready after waiting up to %s s.\n' "$wait_container_ref" "$CONTAINER_START_DURATION_SECONDS" >&2
  printf '%s\n' '--- PostgreSQL startup log (last 200 lines) ---' >&2
  docker logs --tail 200 "$wait_container_ref" >&2 || :
  return 1
}

prepare_database() {
  model_check \
    local \
    "$PROJECT_FOLDER/app" \
    "$APPLICATION_IMAGE" \
    "$TEST_DATABASE_CONTAINER" \
    "$TEST_NETWORK" \
    database 5432 \
    "$DATABASE_NAME" \
    "$DATABASE_USER" \
    "$DATABASE_PASSWORD" \

  db_model_psql "$TEST_DATABASE_CONTAINER" "$DATABASE_NAME" \
    -v runtime_user="$DATABASE_USER" -v runtime_schema="$DATABASE_SCHEMA" \
    -v owner_role="$MODEL_OWNER_ROLE" -v runtime_table="$DATABASE_TABLE" <<'SQL'
  SET test_run.runtime_user = :'runtime_user';
  SET test_run.runtime_schema = :'runtime_schema';
  SET test_run.owner_role = :'owner_role';
  SET test_run.runtime_table = :'runtime_table';
  DO $$
  DECLARE
    runtime_user name := current_setting('test_run.runtime_user');
    runtime_schema text := current_setting('test_run.runtime_schema');
    owner_role name := current_setting('test_run.owner_role');
    app_table text := format('%I.%I', runtime_schema, current_setting('test_run.runtime_table'));
  BEGIN
    IF has_schema_privilege(runtime_user, runtime_schema, 'CREATE')
      OR has_database_privilege(runtime_user, current_database(), 'CREATE')
      OR has_table_privilege(runtime_user, app_table, 'TRUNCATE')
      OR pg_has_role(runtime_user, owner_role, 'MEMBER') THEN
      RAISE EXCEPTION 'Runtime DB privileges are too broad';
    END IF;
    IF NOT has_table_privilege(runtime_user, app_table, 'SELECT')
      OR NOT has_table_privilege(runtime_user, app_table, 'INSERT')
      OR NOT has_table_privilege(runtime_user, app_table, 'UPDATE')
      OR NOT has_table_privilege(runtime_user, app_table, 'DELETE') THEN
      RAISE EXCEPTION 'Runtime DML privileges are missing';
    END IF;
  END;
  $$;
SQL
}

write_env_files() {
  local argument

  ENV_FOLDER="$(mktemp -d "$PROJECT_FOLDER/.test-env.XXXXXX")"
  : >"$ENV_FOLDER/.env"
  : >"$ENV_FOLDER/.envs"
  for argument in "${app_env[@]}"; do
    case "$argument" in
      --env) ;;
      PG_PASSWORD=*) printf '%s\n' "$argument" >>"$ENV_FOLDER/.envs" ;;
      *) printf '%s\n' "$argument" >>"$ENV_FOLDER/.env" ;;
    esac
  done
  chmod 644 "$ENV_FOLDER/.env" "$ENV_FOLDER/.envs"
}

test_deploy_flow() (
  local scenario description output status failure line
  local pass_mark=$'\e[1;32m✔\e[0m' fail_mark=$'\e[1;31m✘\e[0m'
  for scenario in preflight-failure unhealthy logs-failure no-previous disconnect-failure rename-failure; do
    case "$scenario" in
      preflight-failure) description='failed preflight stops deploy; old container keeps running' ;;
      unhealthy) description='unhealthy new version is replaced by the restored previous one' ;;
      logs-failure) description='rollback still works when fetching logs fails' ;;
      no-previous) description='first deploy fails cleanly; nothing to roll back' ;;
      disconnect-failure) description='failed network disconnect restarts the previous version' ;;
      rename-failure) description='failed rename restarts the previous version' ;;
    esac
    status=0
    output="$(
      exec 3>&1 2>&1
      docker() {
        case "$1" in
          run)
            if [[ " $* " == *' --entrypoint node '* ]]; then
              [[ $scenario != preflight-failure ]]
            else
              printf '%s\n' started >&3
            fi ;;
          container)
            case "$*" in
              *AutoRemove*) printf '%s\n' false ;;
              *Health*) printf '%s\n' unhealthy ;;
              *) [[ $scenario != no-previous ]] ;;
            esac ;;
          stop) : ;;
          start) printf '%s\n' container-start >&3 ;;
          network)
            printf '%s\n' "network-$2" >&3
            [[ $scenario != disconnect-failure || $2 != disconnect ]] ;;
          rename)
            printf 'rename %s %s\n' "$2" "$3" >&3
            [[ $scenario != rename-failure ]] ;;
          logs) [[ $scenario != logs-failure ]] ;;
          rm) : ;;
          *) return 98 ;;
        esac
      }
      timeout() { shift 2; "$@"; }
      remove_container() { printf '%s\n' removed >&3; }
      deploy_start_production fixture-app fixture-image '/fixture app' fixture-network fixture-ip 512m 1 \
        --detach --init --name fixture-app --network fixture-network
    )" || status=$?
    failure=''
    if [[ $status == 0 ]]; then
      failure='deploy unexpectedly succeeded'
    else
      case "$scenario" in
        preflight-*) [[ $output != *removed* && $output != *started* && $output != *rename* ]] \
          || failure='deploy went past the failed preflight (removed, started or renamed a container)' ;;
        no-previous) [[ $output == *started* && $output == *'did not become healthy'* && $output != *rename* && $output != *restored* ]] \
          || failure='output does not match a failed first deploy without rollback' ;;
        disconnect-failure | rename-failure) [[ $output == *network-connect* && $output == *container-start* \
          && $output == *'previous version of fixture-app is running again'* && $output != *$'\nstarted'* ]] \
          || failure='previous version was not restarted after the failed step' ;;
        *) [[ $output == *removed* && $output == *started* && $output == *'did not become healthy'* \
          && $output == *'rename fixture-app fixture-app-rollback'* && $output == *'rename fixture-app-rollback fixture-app'* \
          && $output == *network-connect* && $output == *'previous version of fixture-app was restored'* ]] \
          || failure='rollback steps are missing from the deploy output' ;;
      esac
    fi
    if [[ -n $failure ]]; then
      printf '  %s %-18s %s\n' "$fail_mark" "$scenario" "$description" >&2
      printf '      Reason: %s.\n      Deploy output:\n' "$failure" >&2
      while IFS= read -r line; do printf '        | %s\n' "$line"; done <<<"$output" >&2
      return 1
    fi
    printf '  %s %-18s %s\n' "$pass_mark" "$scenario" "$description"
  done
)

PASS_MARK=$'\e[1;32m✔\e[0m'
FAIL_MARK=$'\e[1;31m✘\e[0m'
STEP_TOTAL=12
[[ -z $TEST_PRODUCTION_IMAGE_ARCHIVE ]] || STEP_TOTAL=13
[[ ${1:-} != --deploy-flow-only ]] || STEP_TOTAL=1
step_names=()
step_results=()
step_durations=()
current_step=''
current_step_started=0
failed_step=''

step_start() {
  local head line
  current_step=$1
  current_step_started=$SECONDS
  step_names+=("$1")
  head="===== ${#step_names[@]}/${STEP_TOTAL} $1 "
  printf -v line '%*s' "$(( ${#head} < 95 ? 100 - ${#head} : 5 ))" ''
  printf '\n%s%s\n' "$head" "${line// /=}"
}

step_finish() {
  local exit_status=$1 duration
  [[ -n $current_step ]] || return 0
  duration=$(( SECONDS - current_step_started ))
  step_durations+=("$duration")
  if [[ $exit_status == 0 ]]; then
    step_results+=("$PASS_MARK")
    printf '  %s %s (%s s)\n' "$PASS_MARK" "$current_step" "$duration"
  else
    step_results+=("$FAIL_MARK")
    failed_step="${#step_names[@]}/${STEP_TOTAL}: ${current_step}"
    printf '  %s %s (%s s, exit %s)\n' "$FAIL_MARK" "$current_step" "$duration" "$exit_status" >&2
  fi
  current_step=''
}

step_table() {
  local exit_status=$1 index name name_width=4 border
  for name in "${step_names[@]}"; do
    if ((${#name} > name_width)); then name_width=${#name}; fi
  done
  printf -v border '%*s' "$(( name_width + 2 ))" ''
  border=${border// /─}
  printf '\n┌────┬%s┬────────┬──────────┐\n' "$border"
  printf '│  # │ %-*s │ result │ duration │\n' "$name_width" 'step'
  printf '├────┼%s┼────────┼──────────┤\n' "$border"
  for index in "${!step_names[@]}"; do
    printf '│ %2d │ %-*s │   %s    │ %8s │\n' "$(( index + 1 ))" "$name_width" "${step_names[index]}" \
      "${step_results[index]}" "${step_durations[index]} s"
  done
  printf '└────┴%s┴────────┴──────────┘\n' "$border"
  if [[ $exit_status == 0 ]]; then
    printf '%s %s\n' "$PASS_MARK" 'Tests completed successfully.'
  elif [[ -n $failed_step ]]; then
    printf '%s Tests failed in step %s (exit %s).\n' "$FAIL_MARK" "$failed_step" "$exit_status" >&2
  else
    printf '%s Tests failed (exit %s).\n' "$FAIL_MARK" "$exit_status" >&2
  fi
}

finish_steps() {
  local exit_status=$?
  trap - EXIT
  step_finish "$exit_status"
  step_table "$exit_status"
  printf '%s\n' 'Nothing to delete: the test created no artifacts.'
  exit "$exit_status"
}

build_image() {
  docker build --progress=plain --file "$1" --tag "$2" "${@:3}" "$PROJECT_FOLDER" 2>&1 \
    | awk -v pass_mark="$PASS_MARK" -v fail_mark="$FAIL_MARK" -f "$SCRIPT_FOLDER/docker-build.awk"
}

[[ $# == 0 || ( $# == 1 && $1 == --deploy-flow-only ) ]] || { printf '%s\n' 'Usage: ./app/test/test-run.sh [--deploy-flow-only]' >&2; exit 64; }
trap finish_steps EXIT
step_start 'Shell syntax and deploy flow (local app/deploy.sh)'
for script in "$PROJECT_FOLDER/app/deploy.sh" "$PROJECT_FOLDER/app/db/check.sh" "$SCRIPT_FOLDER/test-run.sh"; do
  bash -n "$script"
done

test_deploy_flow
step_finish 0
[[ ${1:-} != --deploy-flow-only ]] || exit 0

step_start 'Prerequisites: tools, Docker, images and model.sql'
for command in diff timeout; do command -v "$command" >/dev/null || { printf 'Missing command: %s.\n' "$command" >&2; exit 1; }; done

if ! docker info >/dev/null; then
  printf '%s\n' 'Docker is not available: check the daemon and Docker socket permissions.' >&2
  exit 1
fi

if [[ -z $APPLICATION_IMAGE ]]; then
  printf '%s\n' 'Dockerfile has no "ARG IMAGE_NODE=<image>" line; the Node image is read only from there.' >&2
  exit 1
fi

for image in "$APPLICATION_IMAGE" "$POSTGRES_IMAGE"; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    printf 'Docker image "%s" is not available locally.\n' "$image" >&2
    exit 1
  fi
done

if [[ ! -f "$DATABASE_MODEL_FILE" ]]; then
  printf 'Database model "%s" does not exist.\n' "$DATABASE_MODEL_FILE" >&2
  exit 1
fi
step_finish 0

step_start 'Syntax check and unit tests'
docker run \
  --entrypoint bash \
  --network none \
  --rm \
  --volume "$SRC_FOLDER:/home/node/app/src:ro" \
  --volume "$TEST_FOLDER:/home/node/app/test:ro" \
  --volume "$WATCHER_FILE:/home/node/app/watcher.js:ro" \
  --volume "$PROJECT_FOLDER/app/package.json:/home/node/app/package.json:ro" \
  "$APPLICATION_IMAGE" \
  -ceu '
    set -o pipefail
    find /home/node/app/src /home/node/app/test /home/node/app/watcher.js -type f -name "*.js" -print0 | xargs -0 -n1 node --check
    cd /home/node/app
    node --test --test-reporter=./test/reporter.js "test/unit/*.test.js"
  '
step_finish 0

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

step_start 'PostgreSQL and app/db/model.sql'
docker network create --internal "$TEST_NETWORK" >/dev/null
docker run \
  --detach \
  --env POSTGRES_PASSWORD=unused \
  --name "$TEST_DATABASE_CONTAINER" \
  --network "$TEST_NETWORK" \
  --network-alias database \
  --user root \
  "$POSTGRES_IMAGE" >/dev/null
wait_for_database "$TEST_DATABASE_CONTAINER"
printf '  %s\n' 'Preparing database: application role, database and app/db/model.sql ...'
prepare_database
step_finish 0

step_start 'Test image build (Dockerfile.test)'
build_image "$SCRIPT_FOLDER/Dockerfile.test" "$TEST_IMAGE" --build-arg "IMAGE_NODE=$APPLICATION_IMAGE"
step_finish 0

step_start 'Integration API tests'
docker run \
  --env TEST_API_BASE_URL="http://127.0.0.1:$PORT" \
  --name "$INTEGRATION_CONTAINER" \
  --network "$TEST_NETWORK" \
  --rm \
  "${app_env[@]}" \
  "$TEST_IMAGE"
step_finish 0

step_start 'Production image build (Dockerfile)'
build_image "$PROJECT_FOLDER/Dockerfile" "$PRODUCTION_IMAGE"
step_finish 0

step_start 'Database model check (production image)'
production_db_check_source="$(docker run --rm --network none --entrypoint cat --pull never "$PRODUCTION_IMAGE" /node/app/db/check.sh)"
[[ -n "$production_db_check_source" ]]
# shellcheck source=../db/check.sh
source <(printf '%s\n' "$production_db_check_source")
model_args=(prod "$PROJECT_FOLDER/app" "$PRODUCTION_IMAGE" "$TEST_DATABASE_CONTAINER" "$TEST_NETWORK" database 5432 "$DATABASE_NAME" "$DATABASE_USER")
model_check "${model_args[@]}" "$DATABASE_PASSWORD"

probe_variables=(-v database="$DATABASE_NAME" -v schema="$DATABASE_SCHEMA" -v app_table="$DATABASE_TABLE" -v runtime_role="$DATABASE_USER")
while IFS='|' read -r change undo; do
  db_model_psql "$TEST_DATABASE_CONTAINER" "$DATABASE_NAME" "${probe_variables[@]}" <<<"$change"
  if model_output="$(model_check "${model_args[@]}" "$DATABASE_PASSWORD" 2>&1)"; then
    printf 'Comparison missed a DB difference: %s\n' "$change" >&2; exit 1
  fi
  [[ $model_output == *'does not match model.sql'* ]]
  db_model_psql "$TEST_DATABASE_CONTAINER" "$DATABASE_NAME" "${probe_variables[@]}" <<<"$undo"
done <<'SQL'
ALTER TABLE :"schema".:"app_table" ADD COLUMN deploy_probe text;|ALTER TABLE :"schema".:"app_table" DROP COLUMN deploy_probe;
GRANT TRUNCATE ON :"schema".:"app_table" TO :"runtime_role";|REVOKE TRUNCATE ON :"schema".:"app_table" FROM :"runtime_role";
ALTER ROLE :"runtime_role" CREATEDB;|ALTER ROLE :"runtime_role" NOCREATEDB;
CREATE ROLE deploy_probe NOLOGIN; GRANT deploy_probe TO :"runtime_role";|REVOKE deploy_probe FROM :"runtime_role"; DROP ROLE deploy_probe;
ALTER ROLE :"runtime_role" SET statement_timeout = '1234ms';|ALTER ROLE :"runtime_role" RESET statement_timeout;
ALTER ROLE :"runtime_role" IN DATABASE :"database" SET statement_timeout = '1234ms';|ALTER ROLE :"runtime_role" IN DATABASE :"database" RESET statement_timeout;
SQL
if model_output="$(model_check "${model_args[@]}" 'wrong-password-fixture' 2>&1)"; then
  printf '%s\n' 'DB check accepted a wrong password.' >&2; exit 1
fi
[[ $model_output == *'Application login to the database failed.'* && $model_output != *wrong-password-fixture* && $model_output != *"$DATABASE_PASSWORD"* ]]
model_names="$(docker container ls --all --format '{{.Names}}')"
[[ $'\n'"$model_names"$'\n' != *$'\n'"$MODEL_CHECK_REFERENCE_CONTAINER"$'\n'* ]]
model_check "${model_args[@]}" "$DATABASE_PASSWORD"
step_finish 0

step_start 'Deploy flow (deploy.sh from the production image)'
production_deploy_source="$(docker run --rm --network none --entrypoint cat --pull never "$PRODUCTION_IMAGE" /node/app/deploy.sh)"
[[ -n "$production_deploy_source" ]]
# shellcheck source=../deploy.sh
source <(printf '%s\n' "$production_deploy_source")
test_deploy_flow
step_finish 0

step_start 'Production start and preflight probes'
write_env_files
remove_container() { docker rm --force "$1" >/dev/null 2>&1 || :; }
deploy_start_production "$TEST_APPLICATION_CONTAINER" "$PRODUCTION_IMAGE" "$ENV_FOLDER" "$TEST_NETWORK" "$PROJECT_NAME-api" 512m 1 \
  --detach \
  --init \
  --name "$TEST_APPLICATION_CONTAINER" \
  --network "$TEST_NETWORK" \
  --network-alias "$PROJECT_NAME-api"
mkdir "$ENV_FOLDER/invalid"
cp "$ENV_FOLDER/.env" "$ENV_FOLDER/invalid/.env"
cp "$ENV_FOLDER/.envs" "$ENV_FOLDER/invalid/.envs"
printf '%s\n' 'PG_SCHEMA=missing_schema' >>"$ENV_FOLDER/invalid/.env"
application_before_probe="$(docker inspect --format '{{.Id}} {{.State.Running}}' "$TEST_APPLICATION_CONTAINER")"
if probe_output="$(deploy_start_production "$TEST_APPLICATION_CONTAINER" "$PRODUCTION_IMAGE" "$ENV_FOLDER/invalid" "$TEST_NETWORK" "$PROJECT_NAME-api" 512m 1 2>&1)"; then
  printf '%s\n' 'Preflight accepted a non-existent schema.' >&2; exit 1
fi
[[ $probe_output == *'Configuration or DB startup check failed'* ]]
[[ "$(docker inspect --format '{{.Id}} {{.State.Running}}' "$TEST_APPLICATION_CONTAINER")" == "$application_before_probe" && $application_before_probe == *' true' ]]

ownership_variables=(-v schema="$DATABASE_SCHEMA" -v role="$DATABASE_USER")
db_model_psql "$TEST_DATABASE_CONTAINER" "$DATABASE_NAME" "${ownership_variables[@]}" <<'SQL'
CREATE FUNCTION :"schema".deploy_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';
ALTER FUNCTION :"schema".deploy_probe() OWNER TO :"role";
SQL
ownership_probe_status=0
ownership_probe_output="$(deploy_start_production "$TEST_APPLICATION_CONTAINER" "$PRODUCTION_IMAGE" "$ENV_FOLDER" "$TEST_NETWORK" "$PROJECT_NAME-api" 512m 1 2>&1)" \
  || ownership_probe_status=$?
db_model_psql "$TEST_DATABASE_CONTAINER" "$DATABASE_NAME" "${ownership_variables[@]}" \
  <<<'DROP FUNCTION :"schema".deploy_probe();'
if ((ownership_probe_status == 0)); then
  printf '%s\n' 'Preflight accepted a runtime role that owns a schema object.' >&2; exit 1
fi
[[ $ownership_probe_output == *'Configuration or DB startup check failed'* ]]
[[ "$(docker inspect --format '{{.Id}} {{.State.Running}}' "$TEST_APPLICATION_CONTAINER")" == "$application_before_probe" ]]

printf '  %s\n' 'Checking that the production image has no dev dependencies ...'
docker exec "$TEST_APPLICATION_CONTAINER" node --input-type=module -e "
  import { existsSync, readFileSync } from 'node:fs';
  const { devDependencies = {} } = JSON.parse(readFileSync('/node/app/package.json', 'utf8'));
  const present = Object.keys(devDependencies).filter((name) => existsSync('/node/app/node_modules/' + name));
  if (present.length > 0) {
    console.error('Production image contains dev dependencies: ' + present.join(', '));
    process.exit(1);
  }
"
step_finish 0

step_start 'Load test'
docker run \
  --env TARGET_URL="$LOAD_TEST_TARGET_URL" \
  --env CONCURRENT_CONNECTIONS="$LOAD_TEST_CONCURRENT_CONNECTIONS" \
  --env DURATION_SECONDS="$LOAD_TEST_DURATION_SECONDS" \
  --env REQUEST_TIMEOUT_MS="$LOAD_TEST_REQUEST_TIMEOUT_MS" \
  --env MIN_REQUESTS_PER_SECOND="$LOAD_TEST_MIN_REQUESTS_PER_SECOND" \
  --env MAX_P95_LATENCY_MS="$LOAD_TEST_MAX_P95_LATENCY_MS" \
  --name "$LOAD_TEST_CONTAINER" \
  --network "$TEST_NETWORK" \
  "$TEST_IMAGE" \
  node ./test/load/load.test.js
step_finish 0

step_start 'Graceful shutdown'
docker stop --time "$CONTAINER_STOP_TIMEOUT_SECONDS" "$TEST_APPLICATION_CONTAINER" >/dev/null
application_exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$TEST_APPLICATION_CONTAINER")"
if [[ "$application_exit_code" != '0' ]]; then
  printf 'Application did not shut down cleanly (exit code %s).\n' "$application_exit_code" >&2
  exit 1
fi
step_finish 0

if [[ -n "$TEST_PRODUCTION_IMAGE_ARCHIVE" ]]; then
  step_start 'Production image archive (security scan and publishing)'
  ARCHIVE_STARTED=1
  mkdir -p -- "$(dirname -- "$TEST_PRODUCTION_IMAGE_ARCHIVE")"
  docker save "$PRODUCTION_IMAGE" | gzip --stdout >"$TEST_PRODUCTION_IMAGE_ARCHIVE"
  printf '%s\n' "$PRODUCTION_IMAGE" >"${TEST_PRODUCTION_IMAGE_ARCHIVE}.ref"
  printf '  %s\n' "Saved: $TEST_PRODUCTION_IMAGE_ARCHIVE"
  step_finish 0
fi
