# Native child model regression verification

Source: user report / Kanzo `personal#29`; no separate plan file.
User journey: a dashboard viewer can see a native subagent's model while
it runs and after it completes, even when the tool-call arguments omit it.

The bridge now reads a validated copy of the child model at start, before
snapshot writes (including heartbeats), and at end when still missing.

## Regression evidence

All cases below use `test/child-model.test.js`, a fake DSH context, real
bridge events/timers, and a temporary state file.

| Guarantee | Test coverage | Result |
| --- | --- | --- |
| Start captures the model before disposal and retains a copy | Child removed and original model mutated before the first write | PASS |
| Heartbeat fills missing models across lanes without new events | Two children acquire models after the initial debounced write | PASS |
| End captures the last available model into recent runs | Child model appears immediately before end and child is then removed | PASS |
| Tool-call model stays authoritative | Different child model at start, heartbeat, and end | PASS |
| Invalid models are ignored and lookup failures are contained | Empty/invalid fields, invalid optional effort, throwing lookup/current methods | PASS |

Commands used `/opt/homebrew/bin/bun` from the repository root:

- `bun test dsh-bridge/test/child-model.test.js`: before the fix, **6 pass,
  12 fail** (including missing start/heartbeat capture and invalid end
  values); after the fix, **18 pass, 0 fail**, 40 assertions. The empty-array
  parameter was also wrapped as a single test argument to exercise it directly.
- `bun test dsh-bridge`: **36 pass, 0 fail**, 233 assertions across 7 files.
- `bun test --coverage dsh-bridge`: **36 pass, 0 fail**;
  `index.js` **93.88% functions / 86.74% lines**;
  overall **89.80% functions / 89.95% lines**.
- `bun build dsh-bridge/index.js --target=node --outfile=/tmp/bridge-check.js`:
  passed, 1 module bundled.

No Git commands, DSH profile changes, installation, or plugin reload were
performed. Live DSH behavior is not covered by the fake-context suite.
The lead must reload the bridge plugin, trigger/observe a `go-engineer`
run, and verify `activeRuns[].model` and `recentRuns[].model` in the live
state file (for example `wellflow/deepseek-v4.1-flash-1214`).
