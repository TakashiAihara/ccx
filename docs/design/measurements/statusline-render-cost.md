# What one statusline render costs, value by value

Step 0 of `../statusline-snapshot.md`. Measured on 2026-12-07 on an 8-core Linux machine (bash 5.3.9) running 27 Claude Code processes, load average 5-13 during the runs, with claude-config's `statusline-command.sh` at its 2026-12-07 main.

## Results

- One render: 338-398 ms wall time without tracing (5 runs), 81-83 process starts (5 runs under `strace`).
- Where the time goes, grouped by the value each line serves (mean of 5 traced runs, 383 ms in total; time spent inside a function is counted on the line that called it):

| Value | ms per render | Route in the design |
|---|---|---|
| akapen reviews (`akapen list --session ... --json` and `jq`, every render) | 97.8 | none: not carried by ccx (2026-12-29) |
| git (branch, status, ahead / behind, stash, remote) | 36.8 | built-in |
| AI quota (read the cache, then `date` once per window to format reset times) | 32.2 | agent probe (machine) |
| machine (load, CPU, memory, disk) | 20.0 | built-in |
| GPU notebook state and usage (two caches) | 16.0 | center probe or agent probe |
| Devin usage | 14.8 | agent probe (machine) |
| login email and plan | 14.7 | built-in |
| Remote Control state | 14.6 | agent probe (session) |
| loaded channels | 13.2 | agent probe (session) |
| drawing and everything not listed | 12.9 | view |
| session counters (turns, renders, start) | 9.6 | declared / view-local |
| declared state (`ccx-agent status` and its `jq`) | 9.2 | declared |
| PR | 8.7 | agent probe (repo-branch) |
| Claude status page and three cloud bill or credit sources (one cache each) | 5.0-8.3 each, 29.3 together | center probe |
| statusline input parse (one `jq`) | 7.8 | statusline input |
| session PSS | 7.5 | built-in |
| cr usage | 7.1 | agent probe (repo) |
| CI | 6.6 | agent probe (repo-branch) |
| docker count | 6.5 | agent probe (machine) |
| herdr push | 5.0 | stays in the view |
| cache countdown, human id, kaneo task | 3.3-4.1 each | statusline input / view-local / agent probe |
| rate-limit reset times | 1.9, but not exercised: the input carried no rate limits | statusline input |

- Reading a `bg_cached` value costs about 7 ms even when nothing is refreshed: `stat` for the age, `cat` for the value, `mkdir` for the lock when the age is past the TTL. 15 values go through it per render, about 100 ms in total. This cost is per value read, not per value fetched, so it stays until the values come from one call.
- `akapen list` alone took 99 ms (123 ms with `--json`) when timed outside the statusline. The statusline's comment for it says 0.03 s, so it runs synchronously on every render.
- `ccx-agent status --session <id> --json --timeout 500ms`, 40 calls on a live session at load average 5: 3-6 ms, median 4 ms, no failure. The 2 s seen at load average 30 (#189) did not recur at this load; "The render call" below measures it under a busy CPU.

## What it says for the design

- Of the shell version's 383 ms, about 100 ms is reading `bg_cached` values that are already fetched elsewhere. Serving them from ccx-agent's memory in one render call removes that. The 98 ms of akapen stays with the view, which carries it.
- Values that ccx-agent will hold but that still need formatting (reset times) should come back in a form that needs no `date` per window, or the view formats them in-process (the Bun / TS statusline does).

## How it was measured

- Input: the payload `statusline-preview --json` builds for the running session (288 bytes). It carries no rate limits, so the rate-limit formatting cost of a real input (1252 bytes) is not in these numbers.
- Wall time:

```bash
for i in 1 2 3 4 5; do s=$EPOCHREALTIME; bash statusline-command.sh < input.json > /dev/null 2>&1; e=$EPOCHREALTIME; echo "$(( (${e/./} - ${s/./}) / 1000 )) ms"; done
```

- Per line: bash's xtrace with a timestamp and the call stack in `PS4`, set inside the shell because bash ignores `PS4` from the environment when run as root. The time between two trace lines is charged to the first, and to its top-level caller when it runs inside a function.

```bash
bash -c 'PS4="+\${EPOCHREALTIME} \${LINENO} \${BASH_LINENO[*]} |"; BASH_XTRACEFD=9; set -x; . "$1"' _ statusline-command.sh < input.json > /dev/null 2>&1 9> trace.txt
```

- Process starts: `strace -f -ttt -qq -e trace=execve,exit_group`, counting successful `execve`, including any `bg_cached` refresh a run started. Times under `strace` are 2-3 times the untraced ones and are not used.
- A `bg_cached` refresh started during a traced run inherits the trace descriptor, so its lines can interleave with the render's and move a few ms between neighbouring lines. The total stays the render's wall time, and the traced totals (369-415 ms) sit close to the untraced 338-398 ms.
- Running the statusline this way also does what a render does: it starts `bg_cached` refreshes and pushes to the herdr pane of the session it was given.

## The render call

`ccx-agent render` and `status` (v0.1.1-rc.96, 2026-12-27), called one after another from a script, process start included. An isolated `ccx-agent serve`, the callers and N busy loops were pinned to the same core of an 8-core machine; the session had 5 metadata files, the statusline input was `{}` and the spool was empty. `version` starts the same binary and asks nothing. Milliseconds, median / longest; no call failed.

| Busy loops | Calls | render | status | version |
|---|---|---|---|---|
| 0 | 60 | 3.5 / 4.6 | 3.5 / 4.7 | 2.8 / 4.5 |
| 4 | 60 | 25.0 / 30.1 | 20.1 / 30.2 | 15.3 / 22.4 |
| 8 | 60 | 37.3 / 55.9 | 33.9 / 53.0 | 27.2 / 48.0 |
| 30 | 28 | 176.3 / 260.5 | 175.4 / 185.1 | 128.5 / 172.6 |

- Most of a call is starting the process. A view that speaks to the socket itself would save that part.

What else could make a call slow (v0.1.1-rc.96, 2026-12-28), with an isolated serve and its callers on two cores and a center that does not answer. Milliseconds, median / longest; no call failed.

| Condition | render | status |
|---|---|---|
| empty spool | 3.9 / 8.4 | 3.8 / 4.4 |
| 500 events in the spool | 4.0 / 8.8 | 5.1 / 12.3 |
| 2,000 events in the spool | 4.0 / 5.7 | 5.0 / 8.1 |
| 20 callers at once | 31.3 / 76.8 | 39.8 / 90.0 |
| while 12 hooks at a time deliver events | 24.8 / 43.4 | 23.0 / 47.3 |

- On a machine in use, one `render` every 20 s for 24 hours (from 2026-12-28 00:20, rc.96 then rc.97): 4,319 calls, no failure, median 5.1, 99th percentile 10.7, longest 342.2.
- Not measured: stalled disk I/O. In those 24 hours the kernel's `io full` pressure (10 s average) reached 39% at most, against about 70% when 7 of 300 calls passed 200 ms in 2026-09.

## The Bun / TS statusline

cc-runtime v0.2.4 (the view that replaced the shell version), 12 runs each, process start included, 2026-12-29, load average 1.7, caches warm, with the input `statusline-preview --json` builds. "Without" means a stub earlier in PATH that exits 1 at once. Milliseconds, median.

| Run | One render |
|---|---|
| as it is | 126 |
| without `akapen` | 27 |
| without `ccx-agent` | 131 |
| without `git` | 127 |
| without `herdr` | 127 |

- The view starts these commands together, so leaving out any but the longest shows nothing about its cost. Traced in one run: `akapen list` 113, `ccx-agent status` 5, `herdr` 4, six `git` calls 1-3 each.
- CPU time per render: 75 ms, 37 without `akapen` (`getrusage` of the children, 12 runs).
- `akapen list` rendered every registered document to find its title. With that fixed (akapen v0.2.1-rc.13) the command went from 118 (12 runs) to 49 and one render to 66 (15 runs each, longest 51 and 154).
- load, memory and disk are read from files and start no process.
