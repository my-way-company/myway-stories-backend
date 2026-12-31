function show(id, mark, info,    label) {
  label = length(name[id]) > 72 ? substr(name[id], 1, 71) "…" : name[id]
  printf "  %s %-72s %s\n", mark, label, info
  fflush()
}

function parse(id,    end, parts, count, numbers) {
  stage[id] = ""
  number[id] = 0
  end = index(name[id], "]")
  if (substr(name[id], 1, 1) != "[" || end < 3) return
  count = split(substr(name[id], 2, end - 2), parts, " ")
  if (count < 1 || count > 2 || split(parts[count], numbers, "/") != 2 || numbers[1] !~ /^[0-9]+$/) return
  stage[id] = count == 2 ? parts[1] : ""
  number[id] = numbers[1] + 0
}

function flush(current,    key) {
  key = current SUBSEP next_number[current]
  while (key in ready_id) {
    show(ready_id[key], ready_mark[key], ready_info[key])
    delete ready_id[key]
    next_number[current]++
    key = current SUBSEP next_number[current]
  }
}

function finish(id, mark, info,    key) {
  if (done[id] || name[id] ~ /^\[(internal|auth)\]/) return
  done[id] = 1
  if (!number[id]) { show(id, mark, info); return }
  if (!(stage[id] in next_number)) {
    next_number[stage[id]] = 1
    stages[++stage_count] = stage[id]
  }
  if (number[id] > last_number[stage[id]]) last_number[stage[id]] = number[id]
  key = stage[id] SUBSEP number[id]
  ready_id[key] = id
  ready_mark[key] = mark
  ready_info[key] = info
  flush(stage[id])
}

/^#[0-9]+ / {
  id = substr($1, 2)
  rest = substr($0, length($1) + 2)
  if (!(id in name)) { name[id] = rest; parse(id); next }
  if (rest ~ /^DONE [0-9.]+s$/) { sub(/^DONE /, "", rest); sub(/s$/, " s", rest); finish(id, pass_mark, rest) }
  else if (rest == "CACHED") finish(id, pass_mark, "cached")
  else if (rest ~ /^ERROR/) finish(id, fail_mark, "failed")
  else if (rest ~ /^CANCELED/) finish(id, fail_mark, "canceled")
  next
}

NF { other[++others] = $0 }

END {
  for (i = 1; i <= stage_count; i++) {
    for (n = next_number[stages[i]]; n <= last_number[stages[i]]; n++) {
      key = stages[i] SUBSEP n
      if (key in ready_id) show(ready_id[key], ready_mark[key], ready_info[key])
    }
  }
  for (i = 1; i <= others; i++) print "    | " other[i]
}
