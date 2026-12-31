#!/usr/bin/env bash

MODEL_OWNER_ROLE='myway_owner'
MODEL_RUNTIME_ROLE='myway_user_1'

db_model_psql() {
  local model_container_ref="$1" model_database_name="$2"
  shift 2
  docker exec --interactive --env PGOPTIONS='-c client_min_messages=warning' "$model_container_ref" \
    psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$model_database_name" "$@"
}

model_check_login() {
  local image_ref="$1" network_name="$2" host_name="$3" port_number="$4" database_name="$5" login_name="$6"
  local login_password="$7"
  PGPASSWORD="$login_password" docker run \
    --cap-drop ALL \
    --entrypoint psql \
    --env PGCONNECT_TIMEOUT=5 \
    --env PGPASSWORD \
    --network "$network_name" \
    --pull never \
    --read-only \
    --rm \
    --security-opt no-new-privileges:true \
    "$image_ref" \
    -X -At -h "$host_name" -p "$port_number" -U "$login_name" -d "$database_name" -c 'SELECT 1' >/dev/null
}

model_initialize() {
  local model_container_ref="$1" model_database_name="$2" model_source="$3" model_role_password="$4"
  local model_role_exists
  if [[ -z "$model_database_name" || "$model_database_name" == *'='* ||
        "$model_database_name" == postgres://* || "$model_database_name" == postgresql://* ]]; then
    printf '%s\n' 'PG_DATABASE must be a database name, not a connection string or URI.' >&2
    return 1
  fi
  model_role_exists="$(db_model_psql "$model_container_ref" postgres -At -v runtime_role="$MODEL_RUNTIME_ROLE" \
    <<<"SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'runtime_role');")" || return 1
  [[ "$model_role_exists" == 't' || "$model_role_exists" == 'f' ]] || return 1
  if [[ "$model_role_exists" == 'f' ]]; then
    [[ -n "$model_role_password" && "$model_role_password" != *$'\n'* && "$model_role_password" != *$'\r'* ]] || {
      printf '%s\n' 'PG_PASSWORD must be a non-empty single-line value.' >&2
      return 1
    }
  fi

  db_model_psql "$model_container_ref" postgres -v database="$model_database_name" \
    -v expected_runtime_role_exists="$model_role_exists" <<<"$model_source" || return 1
  if [[ "$model_role_exists" == 'f' ]]; then
    local model_password_output model_password_status=0
    model_password_output="$(printf '%s\n%s\n' "$model_role_password" "$model_role_password" \
      | docker exec --interactive "$model_container_ref" \
          psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres -c "\\password ${MODEL_RUNTIME_ROLE}" 2>&1 >/dev/null)" \
      || model_password_status=$?
    if (( model_password_status != 0 )); then
      printf '%s\n' "$model_password_output" >&2
    fi
    return "$model_password_status"
  fi
}

model_dump() {
  local model_container_ref="$1" model_database_name="$2"
  docker exec "$model_container_ref" pg_dump --schema-only --create -U postgres -d "$model_database_name" \
    | sed -e '/^--/d' -e '/^\\restrict /d' -e '/^\\unrestrict /d' -e '/^[[:space:]]*$/d' || return 1

  db_model_psql "$model_container_ref" postgres -At -v database="$model_database_name" \
    -v owner_role="$MODEL_OWNER_ROLE" -v runtime_role="$MODEL_RUNTIME_ROLE" <<'SQL'
  SELECT 'ROLE ' || row_to_json(role_state)::text
  FROM (
    SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin,
          rolreplication, rolbypassrls, rolconnlimit, rolvaliduntil
    FROM pg_roles
    WHERE rolname IN (:'owner_role', :'runtime_role')
    ORDER BY rolname
  ) role_state;
  SELECT 'MEMBERSHIP ' || row_to_json(role_membership)::text
  FROM (
    SELECT granted.rolname AS granted_role, member.rolname AS member_role, grantor.rolname AS grantor_role,
          m.admin_option, m.inherit_option, m.set_option
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    JOIN pg_roles grantor ON grantor.oid = m.grantor
    WHERE granted.rolname IN (:'owner_role', :'runtime_role') OR member.rolname IN (:'owner_role', :'runtime_role')
    ORDER BY granted_role, member_role, grantor_role
  ) role_membership;
  SELECT 'SETTING ' || row_to_json(role_setting)::text
  FROM (
    SELECT COALESCE(r.rolname, '*') AS role_name, COALESCE(d.datname, '*') AS database_name,
           ARRAY(SELECT unnest(s.setconfig) ORDER BY 1) AS settings
    FROM pg_db_role_setting s
    LEFT JOIN pg_roles r ON r.oid = s.setrole
    LEFT JOIN pg_database d ON d.oid = s.setdatabase
    WHERE (r.rolname IN (:'owner_role', :'runtime_role') AND (s.setdatabase = 0 OR d.datname = :'database'))
       OR (s.setrole = 0 AND d.datname = :'database')
    ORDER BY role_name, database_name
  ) role_setting;
SQL
}

model_check_diff() {
  local model_actual_ref="$1" model_expected_ref="$2" model_database_name="$3" model_source="$4"
  local model_action="${5:-check}" model_role_password="${6:-}"
  local model_database_exists model_expected_state model_actual_state model_diff_status

  [[ "$model_action" == 'start' || "$model_action" == 'check' ]] || return 64
  if [[ -z "$model_database_name" || "$model_database_name" == *'='* ||
        "$model_database_name" == postgres://* || "$model_database_name" == postgresql://* ]]; then
    printf '%s\n' 'PG_DATABASE must be a database name, not a connection string or URI.' >&2
    return 1
  fi
  model_database_exists="$(db_model_psql "$model_actual_ref" postgres -At -v database="$model_database_name" \
    <<<"SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'database');")" || return 1
  case "$model_database_exists" in
    f)
      if [[ "$model_action" == 'check' ]]; then
        printf 'Database %s does not exist; the first start creates it from model.sql.\n' "$model_database_name" >&2
        return 1
      fi
      model_initialize "$model_actual_ref" "$model_database_name" "$model_source" "$model_role_password" || return 1
      ;;
    t) ;;
    *) printf '%s\n' 'Database existence check did not return the expected result.' >&2; return 1 ;;
  esac

  model_expected_state="$(model_dump "$model_expected_ref" "$model_database_name")" || return 1
  model_actual_state="$(model_dump "$model_actual_ref" "$model_database_name")" || return 1
  if [[ "$model_expected_state" != "$model_actual_state" ]]; then
    if diff -u --label 'model.sql (expected)' --label "$model_database_name (actual)" \
      <(printf '%s\n' "$model_expected_state") <(printf '%s\n' "$model_actual_state") >&2; then
      model_diff_status=0
    else
      model_diff_status=$?
    fi
    if ((model_diff_status > 1)); then
      printf '%s\n' 'Printing the diff failed.' >&2
    fi
    printf 'Database %s does not match model.sql; reconcile the structure and privileges manually, then redeploy.\n' "$model_database_name" >&2
    return 1
  fi
}

model_check() (
  [[ $# == 10 ]] || { printf '%s\n' 'model_check expects 10 arguments.' >&2; return 64; }
  local model_target_ref="$1" model_app_dir_ref="$2" model_app_image_ref="$3" model_container_ref="$4" model_network_ref="$5"
  local model_host_ref="$6" model_port_ref="$7" model_database_ref="$8" model_user_ref="$9" model_password_ref="${10}"
  local model_reference_ref="${model_container_ref}-model-check" model_pg_image_ref model_source_ref
  [[ $model_target_ref == local || $model_target_ref == prod ]] || return 64
  command -v diff >/dev/null || { printf '%s\n' 'diff is required to compare the database model.' >&2; return 1; }

  model_pg_image_ref="$(docker container inspect --format '{{.Image}}' "$model_container_ref")" \
    || { printf 'Container %s does not exist; start it with ./infra_postgres-run.sh %s.\n' "$model_container_ref" "$model_target_ref" >&2; return 1; }
  [[ "$(docker container inspect --format '{{.State.Running}}' "$model_container_ref")" == true ]] \
    || { printf 'Container %s is not running.\n' "$model_container_ref" >&2; return 1; }

  if [[ $model_target_ref == local ]]; then
    model_source_ref="$(<"${model_app_dir_ref}/db/model.sql")" || return 1
  else
    model_source_ref="$(docker run --rm --network none --entrypoint cat --pull never "$model_app_image_ref" /node/app/db/model.sql)" || return 1
  fi
  [[ -n $model_source_ref ]] || { printf '%s\n' 'model.sql must not be empty.' >&2; return 1; }

  trap 'docker rm --force "$model_reference_ref" >/dev/null 2>&1 || :' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  docker rm --force "$model_reference_ref" >/dev/null 2>&1 || :
  docker run --detach --rm --name "$model_reference_ref" --network none --env POSTGRES_PASSWORD=unused \
    --tmpfs /var/lib/postgresql:size=256m "$model_pg_image_ref" >/dev/null || return 1

  pg_reference_ready() {
    [[ "$(docker exec "$model_reference_ref" cat /proc/1/comm 2>/dev/null)" == postgres ]] \
      && docker exec "$model_reference_ref" pg_isready --quiet
  }
  for _ in {1..60}; do
    [[ "$(docker container inspect --format '{{.State.Running}}' "$model_reference_ref" 2>/dev/null)" == true ]] || break
    pg_reference_ready && break
    sleep 1
  done
  if ! pg_reference_ready; then
    docker logs --tail 50 "$model_reference_ref" >&2 || :
    printf 'Reference database %s is not ready after waiting up to 60 s.\n' "$model_reference_ref" >&2
    return 1
  fi

  model_initialize "$model_reference_ref" "$model_database_ref" "$model_source_ref" 'reference-only' \
    || { printf '%s\n' 'Reference database initialization from model.sql failed.' >&2; return 1; }
  model_check_diff "$model_container_ref" "$model_reference_ref" "$model_database_ref" "$model_source_ref" start "$model_password_ref" \
    || return 1

  model_check_login "$model_pg_image_ref" "$model_network_ref" "$model_host_ref" "$model_port_ref" "$model_database_ref" "$model_user_ref" "$model_password_ref" \
    || { printf '%s\n' 'Application login to the database failed.' >&2; return 1; }
)
