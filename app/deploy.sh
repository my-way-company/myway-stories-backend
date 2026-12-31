#!/usr/bin/env bash
deploy_start_production() (
  (( $# >= 7 )) || { printf '%s\n' 'deploy_start_production expects at least 7 arguments.' >&2; return 64; }
  local deploy_container="$1" deploy_image="$2" deploy_app_dir="$3" deploy_network="$4"
  local deploy_ip="$5" deploy_memory="$6" deploy_cpus="$7" deploy_probe deploy_health
  local deploy_rollback="${1}-rollback" deploy_saved=false
  shift 7
  declare -F remove_container >/dev/null || { printf '%s\n' 'remove_container is not defined.' >&2; return 64; }

  deploy_probe="${deploy_container}-config-${BASHPID}-${RANDOM}"
  trap 'docker rm --force "$deploy_probe" >/dev/null 2>&1 || :' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  timeout --kill-after=3s 30s docker run --rm --name "$deploy_probe" --network "$deploy_network" --pull never \
    --entrypoint node --cap-drop ALL --read-only --security-opt no-new-privileges:true \
    --memory "$deploy_memory" --cpus "$deploy_cpus" --pids-limit 256 \
    --tmpfs /tmp:rw,mode=1777,noexec,nosuid,nodev,size=64m \
    --volume "${deploy_app_dir}/.env:/node/app/.env:ro" --volume "${deploy_app_dir}/.envs:/node/app/.envs:ro" \
    "$deploy_image" --env-file=/node/app/.env --env-file=/node/app/.envs --input-type=module -e '
      const { verifyDatabaseOnStartup, closePool } = await import("/node/app/src/app-core/db-pg.js");
      try { await verifyDatabaseOnStartup(); } finally { await closePool(); }
    ' || { printf '%s\n' 'Configuration or DB startup check failed; the existing container was not replaced.' >&2; return 1; }

  deploy_resume_previous() {
    docker network connect --ip "$deploy_ip" "$deploy_network" "$deploy_container" >/dev/null 2>&1 || :
    if docker start "$deploy_container" >/dev/null; then
      printf 'The previous version of %s is running again.\n' "$deploy_container" >&2
    else
      printf 'Restoring the previous version of %s failed.\n' "$deploy_container" >&2
    fi
  }

  if docker container inspect "$deploy_container" >/dev/null 2>&1; then
    remove_container "$deploy_rollback" || return 1
    if [[ "$(docker container inspect --format '{{.HostConfig.AutoRemove}}' "$deploy_container")" == true ]]; then
      printf 'Container %s runs with --rm, so no rollback copy is kept.\n' "$deploy_container" >&2
      remove_container "$deploy_container" || return 1
    else
      docker stop --time 30 "$deploy_container" >/dev/null || return 1
      docker network disconnect "$deploy_network" "$deploy_container" || { deploy_resume_previous; return 1; }
      docker rename "$deploy_container" "$deploy_rollback" || { deploy_resume_previous; return 1; }
      deploy_saved=true
    fi
  fi

  deploy_restore_previous() {
    [[ $deploy_saved == true ]] || return 0
    remove_container "$deploy_container" || return 1
    docker rename "$deploy_rollback" "$deploy_container" || return 1
    docker network connect --ip "$deploy_ip" "$deploy_network" "$deploy_container" || return 1
    docker start "$deploy_container" >/dev/null || return 1
    printf 'The previous version of %s was restored.\n' "$deploy_container" >&2
  }

  docker run --cap-drop ALL --cpus "$deploy_cpus" --memory "$deploy_memory" --pids-limit 256 --pull never \
    --read-only --security-opt no-new-privileges:true --tmpfs /tmp:rw,mode=1777,noexec,nosuid,nodev,size=64m \
    --volume "${deploy_app_dir}/.env:/node/app/.env:ro" --volume "${deploy_app_dir}/.envs:/node/app/.envs:ro" \
    "$@" "$deploy_image" >/dev/null || { deploy_restore_previous || printf 'Restoring the previous version of %s failed.\n' "$deploy_container" >&2; return 1; }

  for _ in {1..60}; do
    deploy_health="$(docker container inspect "$deploy_container" --format '{{if .State.Running}}{{if .State.Health}}{{.State.Health.Status}}{{end}}{{end}}')" || break
    case "$deploy_health" in
      healthy)
        return 0
        ;;
      starting) sleep 2 ;;
      *) break ;;
    esac
  done
  docker logs --tail 50 "$deploy_container" >&2 || :
  printf 'Container %s did not become healthy.\n' "$deploy_container" >&2
  deploy_restore_previous || printf 'Restoring the previous version of %s failed.\n' "$deploy_container" >&2
  return 1
)
