# Building and witnessing an environment

An agent such as Claude Code builds a desktop app environment from a request
on a [build computer](desktop-build-computer.md): it makes the seed through
the app, makes the change the task asks for, exports the bundle with the task
it writes, and then witnesses the task in a fresh computer of that bundle.
REA runs its own capture, task draft and export inside the build computer and
grades the witness with the same checks the exported verifier runs.

| Tool                       | What it does                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `start_build_capture`      | Downloads the package lists as the computer's user and launches the app under REA's capture                              |
| `mark_build_checkpoint`    | Takes a named checkpoint and returns the capture's counts and the files that changed                                     |
| `stop_build_capture`       | Stops the capture and returns its checkpoints and the task drafts, from `seed` to `end` and on to each `end-<task name>` |
| `export_build_environment` | Exports the bundle with the agent's tasks inside the computer and copies it to a folder here                             |
| `check_build_task`         | Grades a task against the app's live state; with a `stage`, files the check in the witness                               |
| `measure_build_task`       | Runs a bundle's task in fresh computers for a model and records how hard it is in the bundle                             |

These tools use MCP. Pass the `computer_id` from `start_build_computer`
for tools that act on a live computer. `measure_build_task` takes the absolute
path to an exported bundle and runs the task in fresh computers.

REA's skill walks an agent from a request such as "build me an Inkscape
environment where the agent changes a poster's headline" to a witnessed
bundle with these tools: the questions it asks first, when it stops for the
person, the install, the seed, the task, the witness and its final report.
See [desktop builds](https://github.com/morluto/rea/blob/main/.agents/skills/reverse-engineer-anything/references/desktop-build.md).

## Build

1. `start_build_computer` from a request. REA is installed in the computer.
2. `start_build_capture`. REA first checks the installed runtime's export
   schema for synthetic-seed support. If the archive is too old, repack a
   current REA, update `REA_BUILD_COMPUTER_REA_ARCHIVE`, restart the REA MCP
   server and start a new build computer. REA then writes an apt configuration under
   `~/.rea-build/apt` and runs `apt-get update` as the computer's user, so the
   capture finds the package's sources (`package_lists` counts the lists,
   and `package_lists_error` gives apt's exit status and last lines when the
   download failed; a later start runs the update again until one succeeds). It then starts `rea capture-desktop-application
   --desktop-entry <entry>`
   in the computer, leaving `~/.rea-build` out of every checkpoint, and returns
   once the app's window is open, with a screenshot. For an app installed
   from a `.deb` file, the build layer keeps that file at
   `/opt/rea/package.deb` and the capture records it with `--package-file`. Do not open the app from
   the menu first: the capture refuses an app whose window is already open.
   When the capture ends before the window opens, REA reads its output. An app
   that exits at launch, such as one missing a runtime, is reported with its
   program, exit code, run time and the last lines of its stderr, at most 8
   lines and 800 characters of the last 8 KiB the capture keeps, and
   `details.diagnostics` keeps the capture's record of the session. A capture
   that failed, such as one refusing to start, gives its own message and
   remediation, with the whole failure in `details.diagnostics.command_failure`
   and, when its cleanup is incomplete, the run tokens and paths it left in
   `details.resources`. A checkpoint or stop that finds the capture ended
   reads its output the same way.

   `state_paths` names files or folders in the computer's home that hold the
   app's state, relative to the home, after `~/` or absolute under it, at
   most 16; each becomes a `--state-path` of the capture, so it is retained
   from the start and its files count as the app's even before they exist.
   REA counts a file as a document only when an app window's title shows its
   name or `~/` path, so name the file the app will save when its title shows
   something else, as MuseScore's shows a score's title: a file outside
   hidden folders, other than a lock such as LibreOffice's `.~lock.<name>#`,
   becomes a document, which the bundle owns, seeds and opens
   at launch, and one under a hidden folder such as `~/.config/MuseScore` the
   app's own state, also when that folder is a link elsewhere in the home. A
   path with `..`, or naming the home itself, is refused before the computer
   is asked; the computer refuses an absolute path outside its home, one in
   `~/.rea-build`, and one a link leads out of the home or into
   `~/.rea-build`, resolving a path that does not exist yet through its
   nearest existing folder, and starts nothing.

3. Make the seed through the app with `act_on_build_computer`, saving it
   where the user keeps such files, such as `~/Documents`, then
   `mark_build_checkpoint` `seed`.
4. Make the change the task will ask for, save it, and
   `mark_build_checkpoint` `end`.
5. Call `stop_build_capture`. Review the checkpoints, package sources,
   limitations, and [task draft](desktop-application-tasks.md#describe-the-change).
   If the draft reports unowned document changes, capture again with those
   paths in `state_paths`.
6. Write the task prompt and checks from the draft. Name the app in the
   prompt. For file-based tasks, all checks must pass at the selected end,
   and at least one must fail conclusively on the seed.
7. Call `export_build_environment` with the tasks and an absolute path to a
   new or empty `directory`. Each entry contains `task` and can set
   `end_checkpoint`, which defaults to `end`. Use an `end-<task name>`
   checkpoint for a later task. The capture's `later_drafts` compare each
   later end with the preceding end. If present, `near-<task name>` must
   fail at least one check.

   Export uses the `seed` checkpoint and marks the seed as synthetic.
   Check the bundle's limitations for excluded files and
   [host identity handling](desktop-application-export.md#host-name-and-user).
   See [package inputs](desktop-application-export.md#applications-from-a-deb-file)
   for dependency handling. If export reports incomplete cleanup, check
   the reported path before retrying.

8. `close_build_computer`.

A checkpoint name is lowercase letters, digits, dot, dash and underscore; the
capture's own `baseline`, `stop`, `time-limit` and `exit` are refused, and so
is a name already reported. If cancellation interrupts the optional screenshot,
retry the same name to recover the original acknowledgement. The capture
acknowledges once it has walked the home and retained what changed: `entries` walked, `changes`
since the checkpoint before, `retained_files` and `retained_bytes`, and up to
ten `changed_files`, home-relative, with `more_changed_files` counting the
rest. Folders are left out. Files an app window's title has named so far
come first, as a document saved and no longer held open is in Gnumeric, LyX
or Tiled; then files named themselves in `state_paths`; then those the app
holds open, those under a selected folder and those in its state
directories; then the rest; and caches and WebKit, Chromium or QtWebEngine
storage last, even under a selected folder such as `.config/libreoffice`
with its icon cache, each by path. So a save's document leads the list.
When the computer's REA is older than these lists,
as when `REA_BUILD_COMPUTER_REA_ARCHIVE` still names an earlier build, the
checkpoint is still taken and both are `null`: which files changed is
unknown. Pack the current REA into the archive to get them back.

Each step can be asked again after its answer was lost:

- A start whose answer is lost, or whose window never opened, stops the
  capture it may have left running. Until the computer confirms that stop,
  REA keeps the capture and the next `start_build_capture` retries the stop
  before starting another.
- A checkpoint the capture took whose acknowledgement was lost comes back
  from the capture's own log when the same name is marked again.
- A stop whose summary or draft was not read finishes when stop is asked
  again, and a finished stop repeats its result. The draft and the export
  trust the checkpoints the capture's own Evidence records.
- A step that saved something, such as an export's bundle or the witness's
  record, returns it even when its call is cancelled or the computer closes
  as the save finishes. `start_build_capture` saves nothing, so a close or
  cancellation during its screenshot of the opened app cancels it.

The capture, the draft and the export run as the computer's user in its home,
without any `AGENTENV_*` variable, so neither REA nor the app holds the
computer's control token. REA sends each command through agentenv's
`computer-exec/v1` route with that token, which stays in REA, and reads larger
outputs, such as the draft, the export's Evidence and the bundle's file
list, from files under `~/.rea-build` through `data/get`, since a command's
output is capped at 1 MiB. In a command's Evidence or failure read this way,
as in its own output, REA replaces the token in every string, after checking
the Evidence's digest; the bundle's files arrive as they are.

Calls on one computer run one at a time, in the order REA receives them:
an action, a capture step, a check or a close waits until the call before
it on that computer has answered, and sends progress notifications while
it waits. So a check reads the app with no action half done, and a witness
stage is admitted, read and filed before anything else on that computer
runs. Calls on different computers run side by side. Closing a computer
cancels the call in progress on it and refuses the calls still waiting.

## Witness

Start a fresh computer from the exported folder with `start_build_computer`
and `{"source":{"kind":"bundle","path":"/absolute/path/to/bundle"}}`.
AgentEnv boots the app with the seed and opens the seed document when the
bundle declares one. When the computer never
gets ready and the bundle's seed holds lock files, the start's error names
them: delete them from the bundle, or export again, which leaves them out.
A bundle records no state directories, so the error names only files by a
profile lock's name and LibreOffice's document locks.
Then, with the task exactly as exported:

| `stage`       | Before it                                                           | Its checks must              |
| ------------- | ------------------------------------------------------------------- | ---------------------------- |
| `seed`        | nothing; give an absolute `directory` path to a new or empty folder | fail at least once           |
| `after_edit`  | the task done through the app from its prompt alone                 | all pass                     |
| `near_miss`   | a change that is almost right, such as a misspelled line            | fail at least once           |
| `after_reset` | `act_on_build_computer` with `action: "reset"` as the last change   | each come out as on the seed |

`check_build_task` reads the app's `data/get`, takes the views it returns
beside the files and evaluates each check with REA's evaluator, the one the
export validates tasks with and the exported verifier mirrors, one result per
check. Once the files settle it runs the task's
[readers](desktop-application-tasks.md#readers) in the computer through
`computer-exec/v1`, as the verifier does, and a check through a reader reads
that reader's view. A task of [screen judges](desktop-application-tasks.md#screen-judges)
reads no files: REA takes a screenshot and runs the bundle's own judge on it
with the agentenv runner's Python and model endpoint. Like the verifier, it grades only once the app's files settle, since an
app such as Gnote saves a few seconds after the last key. It reads `data/get`
every 0.5 s and grades once every file's bytes have held for 3 s, counted
from the read that returned them. 15 s after the first read began, it grades
the last completed read: no read starts then, and one still running is cut.
It sends progress notifications while it waits. The result's `settled` says
whether the files settled, and `read_cut` whether the bound cut a read; each
stage in the record keeps both. Every check therefore costs at least 3 s,
and a save that lands more than 3 s after the first read returns is still
missed; see
[grading once the app has saved](desktop-application-export.md#grading-once-the-app-has-saved).
Without `stage` it only grades. The `seed` stage begins a recording
of the display under REA's own request id, one per computer; a seed check
that fails after it, such as on a failed read of the app's state or a lost
reply to the recording's start, can be asked again, and asks for the
recording under the same id, which the computer answers with the recording
it already began. The stages come in order. The edit and the near miss each
need an applied click, drag, scroll, type, typed secret or key since the stage before, with
no reset after the last of them, since a reset puts the seed back rather than
changing the app; `after_reset` needs the reset as the last change, and a
reset that leaves any check unlike on the seed fails the witness, its
stage's `remediation` naming those checks. On a computer started from a
bundle folder, the seed refuses a task whose `tasks/<name>.json` or verifier
in the bundle differs from what the export writes for it. A reset
relaunches the app, and REA waits until the computer is ready again before
answering, sending progress notifications while it waits.

Re-export bundles whose generated verifier uses an older evaluator before
witnessing them with current REA. The verifier must match the current export
exactly; re-exporting uses the existing capture Evidence and task inputs,
which remain unchanged.

Only a check that fails on what the app's view shows counts as a failure. A
check that fails because its file or table could not be read, such as an
SQLite file locked past the reader's wait, or because what it looks for may
lie in what its view cut, is `undecided` in its result: it shows nothing
about the task. That covers a line `lines_present` misses in a text view cut
at 5,000 lines, a row `row_present` misses in a table whose view keeps only
its first rows, a `value_equals` or text check pointer that names nothing
in a truncated view or past a cut zip listing, the absence checks and counts
on a cut view, and `text_equals` or `text_contains` of an element on one,
even where the element's kept text holds the value, since the cut may have
dropped text from between its runs. Any other check that passes on what the
view kept stays decided, and so does a value found there that differs from
the one expected.
The result's `passed` and description are the exported verifier's, which has
no undecided results. A stage that only undecided checks would settle, such
as a near miss whose one failing check could not read its file, files nothing
and is refused; check it again once the files read whole.

A stage whose checks do not show what it must ends the witness, and so does
`after_reset`. REA then ends the recording, fetches its segments through
`data/get`, each checked against the recording's manifest, and writes into
`directory`:

- `recording/NNNN.mp4`, the recording's segments;
- `witness.json`, REA Evidence (`rea.desktop-build-witness`) holding the
  verdict, the stage that failed if one did, the task's name and SHA-256,
  each stage's results with how many logged actions came before it and
  whether the app's files had settled (`settled`), the
  computer's [action log](desktop-build-computer.md#act) as it keeps it, each
  action with its arguments, timing and outcome, with `actions_dropped`
  counting the earliest actions it no longer keeps, and the recording's
  segments with their sizes and SHA-256. The record's limitations say when
  the log dropped actions or cut arguments, which each entry names in
  `truncated_arguments`, and which stages graded files that had not settled.

The stages' rules read the log's count of actions and the last applied
action of each kind, which it keeps for the whole session, so they hold
however many entries it dropped. The result returns the same record. When writing it fails, such as for a
folder something else wrote into, the witness keeps its stages: check the
stage that ended it again, with the same task, and REA writes the record
without checking again. Once it is saved, the same check returns the saved
record again, so a record saved as its call was cancelled is not lost.
Cancellation during the published record's final handle cleanup returns the
record Evidence with the error. When cleanup also fails, the next matching
check retries those handles and returns the existing record without recording
or writing it again. A
computer is witnessed once; witness again from a fresh computer. A bundle of
several tasks is witnessed one task per fresh computer: the seed stage
refuses a task whose steps and verifier differ from the bundle's for that
task's name, so each task's record shows that task alone from the seed.

## Measure

`measure_build_task` takes a bundle folder, a task's name, a `model`, an
`agent` (`claude-code` by default) and `budget_usd`. It runs the task through
REA's helper, `bridge/agentenv/solve.py`, with the agentenv runner's Python on
this host, one solve at a time, each in a fresh computer the run tears down:
the bundle's own steps, with the agent deployed as the solver on the model.
The model endpoint is the one agentenv reads where REA starts,
`LITELLM_BASE_URL` and `LITELLM_API_KEY` or `[model]` in
`.agentenv/config.toml`; REA holds no model client and never reads the key.

Each solve uses a private agentenv sandbox root. If the helper stops before
reporting cleanup, REA terminates each sandbox agentenv lists under that root
(`local_sandbox_ids`), including one killed while it recorded its ports, and
keeps the root when cleanup fails. agentenv keeps a sandbox's folder until its
teardown is confirmed, so once that root is empty the solve's cleanup is
verified, report or not. On macOS, REA cannot verify host processes left by a
recovered sandbox.

| Solves finished | Passes    | Band       | Next          |
| --------------- | --------- | ---------- | ------------- |
| 3               | 0         | `too_hard` | stop          |
| 3               | 3         | `too_easy` | stop          |
| 3               | 1 or 2    |            | 2 more solves |
| 5               | 1, 2 or 3 | `in_band`  | stop          |
| 5               | 4         | `too_easy` | stop          |

A solve agentenv reports `failed`, `unscored` or `cancelled` did not finish:
it is run again, at most twice, and not counted, though its cost is. Before
each solve the measure stops, `stopped: "budget"`, when the largest cost so
far would take the total past `budget_usd`; a solve's cost is known only when
it ends, from Claude Code's last trajectory record, so the first solve always
runs and a solve that reports no cost stops the measure. A solve whose helper
is stopped before it reports, by the solve's deadline or killed from outside,
counts as `failed` with no known cost, so the measure records it and stops. A
solve that could not run at all, such as for want of a model endpoint, ends the measure with
its error and records nothing.

The result and `difficulty.json`, at the bundle's root, keep per task: the
model, agent and time; the band and why it stopped; `k`, the finished solves,
the passes and unfinished solves; the cost in all and the budget; each
finished solve's turns; `failures_per_check`, how many finished solves failed
each check; each solve's outcome, turns, cost, seconds, failed checks,
instance id and the error agentenv reported for it; `task_sha256`, the
SHA-256 of the task's steps file followed by its verifier, so a record whose
task changed since shows it is stale; and
REA's and agentenv's versions. Measuring a task again replaces its record and
keeps the others. A `difficulty.json` or README REA cannot read or parse is refused
before any solve and left as it is, and measures of one bundle write one at a
time, so neither loses the other's record. The README gets a Measured difficulty section with one
line per task, which agentenv ignores like the file.
