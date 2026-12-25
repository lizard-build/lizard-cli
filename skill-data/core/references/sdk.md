# Building with Lizard (Lizard SDK)

Use Lizard SDK when the user's own code creates and drives sandboxes or manages Lizard resources: an agent framework, a code-execution feature, a backend that gives each of its users a machine. For one-off work from a terminal, use the CLI instead.

## Contents

- [Install and configure](#install-and-configure)
- [Quickstart](#quickstart)
- [Commands and output](#commands-and-output)
- [Files](#files)
- [Stateful code (CodeSandbox)](#stateful-code-codesandbox)
- [Ports](#ports)
- [Keep files (volumes)](#keep-files-volumes)
- [Lifecycle, pause, snapshots and fork](#lifecycle-pause-snapshots-and-fork)
- [Desktop (computer use)](#desktop-computer-use)
- [Browsers](#browsers)
- [Sandboxes for your own users](#sandboxes-for-your-own-users)
- [Platform APIs](#platform-apis)
- [Lizard Git from code](#lizard-git-from-code)
- [Billing from code](#billing-from-code)
- [Errors](#errors)

## Install and configure

| SDK | Install | Requires |
|---|---|---|
| TypeScript | `npm install @lizard-build/sdk` | Node.js 18.16+ |
| Python | `pip install lizard-sdk` | Python 3.10+ |

This guide matches SDK 0.1.59 or later.

The SDK reads `LIZARD_API_KEY` and, optionally, `LIZARD_API_URL` (default `https://lizard.build`); `apiKey` / `api_key` and `apiUrl` / `api_url` override them. It does not load `.env` files. Create a key with `lizard keys create <name> --project <project> --json`: a key limited to one project is safest when the code runs somewhere else. The key is shown once; pass it to the program as `LIZARD_API_KEY`. With no key passed and no `LIZARD_API_KEY`, the SDK (1.0.35 and later) uses the `lizard` CLI's sign-in from `~/.lizard/config.json` (or `$LIZARD_HOME/.lizard/config.json`), so after `lizard login` code on the same machine needs no key. Static methods (`Sandbox.connect`, `Sandbox.list`, `Sandbox.restore`, `Sandbox.deleteSnapshot`, `CodeSandbox.create`) read `LIZARD_API_KEY` too, not the key given to `new Lizard`: on a server holding several keys pass `apiKey` / `api_key` to them, or use `lizard.connect(id)`.

Sandboxes and volumes need a project: `new Lizard({ project })` / `Lizard(project=...)` takes its ID, slug or unique name; use the exact ID when names are ambiguous. Platform APIs work without one.

Options for `create()` (TypeScript / Python):

| Option | Purpose |
|---|---|
| `size` | `mini` (1 vCPU / 2 GB, $0.0081/h; `base`, `claude`, `codex` and `interpreter` templates only; SDK 1.0.12 or later), `small` (2 vCPU / 4 GB, $0.0162/h), `medium` (4 vCPU / 8 GB, $0.0324/h, default), `large` (8 vCPU / 16 GB, $0.0648/h), `big` (16 vCPU / 32 GB, $0.1296/h; `base`, `claude`, `codex`, `interpreter`, `desktop` templates; paid accounts) |
| `timeoutMs` / `timeout_ms` | Lifetime; default 300,000 ms (5 minutes); `0` means no deadline (the sandbox runs until it is paused or deleted). Pro trial: at most 3,600,000 (1 hour), `0` gets 1 hour, longer is 403 `TRIAL_SANDBOX_LIFETIME` |
| `onTimeout` / `on_timeout` | What the end of the lifetime does: `"delete"` (default) or `"pause"` (paused files only, like `pause()`; a resume runs with no lifetime until `setTimeout` sets one). Firecracker sandboxes only (400 `ON_TIMEOUT_PAUSE_UNSUPPORTED`); not on the Pro trial (403 `TRIAL_ON_TIMEOUT_PAUSE`) |
| `idleTimeoutMs` / `idle_timeout_ms` | Pause the sandbox (files only) once it has been idle this long, 60000–604800000 ms; off by default. Idle = almost no CPU, almost nothing sent, no API calls on it. Change later with `setIdleTimeout(ms \| null)` / `set_idle_timeout(ms \| None)`. Firecracker only (400 `IDLE_PAUSE_UNSUPPORTED`); not every account yet (403 `IDLE_PAUSE_UNAVAILABLE`) |
| `envs` | Environment variables for every command in the sandbox (up to 256) |
| `metadata` | Your own string labels, returned by `getInfo()` / `get_info()` (up to 64) |
| `region` | Region ID; omit to use the platform default |
| `volumeName` / `volume_name`, `volumeId` / `volume_id` | Attach a persistent volume at `/workspace` |
| `snapshotId` / `snapshot_id` | Start from a saved snapshot |
| `lizardToken` / `lizard_token` | One of your own keys: the sandbox's `lizard` gets a new key limited to its project, deleted with it. Someone else's key is skipped without an error |

Templates: `base` (default), `interpreter` (Python with data libraries, plus Node 22), `codex`, `claude` (one coding agent each), `desktop`. The SDK and CLI give a sandbox 5 minutes by default; the raw API and the dashboard give none. Commands do not reset the deadline. Pricing is flat by size, billed per second while the sandbox runs; a sandbox restored from a snapshot runs at the source's size and is billed at that size; volumes bill separately.

An account's limit counts vCPU of running sandboxes (Mini 1, Small 2, Medium 4, Large 8, Big 16): 60 vCPU on Pro, 330 on Pro 5x, 660 on Pro 10x and 1,800 on Pro 25x (called Pro 20x until 2026-12-16). Nano have their own count: 100 at once on Pro, 500 on Pro 5x, 1,000 on Pro 10x and 2,500 on Pro 25x; a mix splits the plan (on Pro, 50 Nano use half of it and leave 30 vCPU). The trial runs 1 Small, 2 Mini and 2 Nano at a time, US regions only (no size = small); Medium, Large and Big unlock after the first payment (403 `TRIAL_SANDBOX_SIZE` for Medium, `SANDBOX_SIZE_NOT_ALLOWED` for Large or Big, `TRIAL_SANDBOX_REGION`, and `TRIAL_SIZE_RUNNING` for a second Small or a third Mini or Nano). A trial sandbox is deleted 1 hour after it starts at the latest: a longer `timeoutMs` or `setTimeout` past that answers 403 `TRIAL_SANDBOX_LIFETIME`. Starts are limited only on the trial (6 a minute, 30 an hour, 100 a day); Pro, Pro 5x, Pro 10x and Pro 25x have unlimited starts. Over a limit, a `LimitExceededError` (status 429) with `code` `SANDBOX_LIMIT_REACHED` (`unit` `vcpu`, `limit`, `running`, `needed`) or `SANDBOX_RATE_LIMITED` (`retryAfterS`). More than 32 commands at once in one sandbox gives `EXEC_LIMIT_REACHED`.

## Quickstart

```ts
import { Lizard } from '@lizard-build/sdk'

const lizard = new Lizard({ project: 'my-project' })
const sandbox = await lizard.create('base', { timeoutMs: 300_000 })
try {
  await sandbox.fs.write('/tmp/hello.txt', 'Hello from Lizard!')
  const result = await sandbox.process.exec('cat /tmp/hello.txt')
  if (result.exitCode !== 0) throw new Error(result.stderr)
  console.log(result.stdout)
} finally {
  await sandbox.kill()
}
```

```python
from lizard import Lizard

lizard = Lizard(project="my-project")
with lizard.create("base", timeout_ms=300_000) as sandbox:
    sandbox.fs.write("/tmp/hello.txt", "Hello from Lizard!")
    result = sandbox.process.exec_("cat /tmp/hello.txt")
    if result.exit_code != 0:
        raise RuntimeError(result.stderr)
    print(result.stdout)
```

Always kill the sandbox when done: `try/finally` in TypeScript, the `with` block in Python.

## Commands and output

`process.exec(cmd)` / `process.exec_(cmd)` returns stdout, stderr and the exit code. A nonzero exit code is a result to check; request failures throw or raise.

- `onStdout` / `onStderr` (`on_stdout` / `on_stderr`) stream output while the call still waits for the end.
- `timeoutMs` / `timeout_ms` bounds one command: 1–600 seconds, **60 seconds by default**. Past it the SDK gives up with a `DOMException` named `TimeoutError` (TypeScript) or `httpx.ReadTimeout` (Python), not a `LizardError`. Pass it for anything slower, such as `pip install`; run longer jobs with `nohup … &` and poll a log.
- Output keeps 512 KiB per stream, then `truncated` is set.
- `envs`, `workdir` and `user` (e.g. `user: 'user'`, the template's unprivileged account) apply to that command only.
- `onPid` / `on_pid` gives the pid before any output; `process.list()` lists commands and `process.kill(pid, 'SIGKILL')` signals the whole process tree.
- An argv array runs the binary without a shell, so text from a model or a user cannot run commands.

## Files

`fs.write`, `fs.read`, `fs.readBytes` / `fs.read_bytes`, `fs.list`, `fs.stat`, `fs.makeDir` / `fs.make_dir`, `fs.move`, `fs.remove`. Use absolute paths. Writes take text or bytes; bytes are stored exactly, so read binary files back with `readBytes()` / `read_bytes()`. A missing path raises `NotFoundError`. `list()` and `stat()` entries carry `type`, `size`, `mode`, `permissions`, `owner`, `group` and `modTime` (`mod_time` in Python). Reads stop at 15 MB (HTTP 413). File watching is not available yet.

## Stateful code (CodeSandbox)

`CodeSandbox` boots the `interpreter` template and runs Python in a persistent Jupyter kernel, so variables, imports and functions survive between calls. Plain `process.exec` starts a new process each time.

```ts
import { CodeSandbox } from '@lizard-build/sdk'

const sandbox = await CodeSandbox.create({ projectId })
try {
  await sandbox.runCode('import pandas as pd\ndf = pd.DataFrame({"x": [1, 2, 3]})')
  const run = await sandbox.runCode('int(df.x.sum())')
  const out = run.results[0]
  if (out?.type === 'result') console.log(out.data)   // "6"
} finally {
  await sandbox.kill()
}
```

```python
from lizard import CodeSandbox

with CodeSandbox.create(project_id=project_id) as sandbox:
    sandbox.run_code('import pandas as pd\ndf = pd.DataFrame({"x": [1, 2, 3]})')
    print(sandbox.run_code("int(df.x.sum())").results[0].data)   # "6"
```

An `Execution` has `stdout`, `stderr`, `results` (the last expression as text, charts and images as base64 PNG, HTML), `error` (`name`, `message`, `traceback`) and `executionCount`. A code error is a result, not an exception. `createContext()` / `create_context()` starts a separate kernel with its own state; `restartContext` clears one. `timeoutMs` (default 60 s) bounds one call: the kernel is interrupted, keeps its state, and `error.name` is `TimeoutError`. `bash` and `javascript` run as fresh processes with no state; `javascript` uses the template's Node 22. With numpy 2, a bare `df.x.sum()` displays as `np.int64(6)`: convert to `int` for plain output.

## Ports

Start the server on `0.0.0.0` inside the sandbox, then publish the port:

```ts
const { hostname, url, accessToken } = await sandbox.exposePort(3000)
const res = await fetch(`https://${hostname}/api`, { headers: { 'X-Lizard-Access-Token': accessToken } })
await sandbox.unexpose(3000)
```

```python
exposed = sandbox.expose_port(3000)
res = httpx.get(f"https://{exposed.hostname}/api", headers={"X-Lizard-Access-Token": exposed.access_token})
sandbox.unexpose(3000)
```

The port is private: every request needs the token in the `X-Lizard-Access-Token` header, or once as `?lizard_token=<token>` in a browser, which then keeps a cookie. `url` already carries the token, so treat it like a password. `getHost(port)` / `get_host(port)` returns only the hostname, without a scheme.

## Keep files (volumes)

Only files on an attached volume outlive the sandbox; volumes mount at `/workspace`. A volume attaches to one sandbox at a time, and the sandbox runs in the volume's region, so omit `region` when attaching one.

```ts
await lizard.volumes.getOrCreate('agent-files', { sizeGb: 10 })
const sandbox = await lizard.create('base', { volumeName: 'agent-files' })
```

```python
lizard.volumes.get_or_create("agent-files", size_gb=10)
sandbox = lizard.create("base", volume_name="agent-files")
```

Names are unique within a project: `getOrCreate` returns the existing volume, `create` raises `ConflictError`. New volumes are 1–50 GB (default 5), or up to 1,000 GB on Pro 5x, Pro 10x and Pro 25x. `volumes.list()`, `volumes.get(nameOrId)` and `volumes.delete(nameOrId)` (deletes the files too). Grow one with `lizard.volumes.resize('agent-files', 20)` / `lizard.volumes.resize("agent-files", 20)`; volumes only grow.

## Lifecycle, pause, snapshots and fork

| Task | TypeScript | Python |
|---|---|---|
| Reconnect by ID | `Sandbox.connect(id)` | `Sandbox.connect(id)` |
| Status | `sandbox.getInfo()` | `sandbox.get_info()` |
| New lifetime from now (1000–2147483647 ms); optionally change what its end does | `sandbox.setTimeout(ms, { onTimeout: "pause" })` | `sandbox.set_timeout(ms, on_timeout="pause")` |
| Pause after this long idle, or never (`null` / `None`) | `sandbox.setIdleTimeout(900_000)` | `sandbox.set_idle_timeout(900_000)` |
| List a project's sandboxes | `Sandbox.list({ projectId })` | `Sandbox.list(project_id=...)` |
| Kill | `sandbox.kill()` | `sandbox.kill()` |
| Pause (files only, ~1 s at any RAM, processes end; resume boots fresh) and resume | `pause()`, `resume()`, `waitForStatus(s)` | `pause()`, `resume()`, `wait_for_status(s)` |
| Snapshot (about 2 s, the source keeps running) | `snapshot(name)` | `snapshot(name)` |
| Start a sandbox from a snapshot (about 0.4 s) | `Sandbox.restore(id)` | `Sandbox.restore(id)` |
| Copies of a running sandbox's files, each booting fresh with no memory or running processes (each counts toward the running limit) | `fork({ count })` | `fork(count=...)` |

A snapshot restores only in its own project and region. The user who took it and the members of its project can restore it. Restoring it into any other project throws `AuthenticationError` with `code` `SNAPSHOT_SCOPE`. To start many sandboxes that each keep their own files from one snapshot, take it without a volume and pass `volumeId` to each `restore`. A sandbox with a volume cannot be forked. `fork()` returns one entry per copy, with `sandbox` or `error` (for example the account's sandbox limit). Delete snapshots with `Sandbox.deleteSnapshot(id)`; sandboxes already restored keep running.

## Desktop (computer use)

The `desktop` template has a graphical desktop with Chromium on `DISPLAY=:1`. `sandbox.desktop.start({ width, height })` starts it and returns `url` (watch and control) and `viewOnlyUrl` (watch only). Both are credentials: never log them, and share `viewOnlyUrl` when someone only needs to look. Then drive it with `screenshot()` (PNG bytes), `click(x, y)`, `moveMouse`, `drag`, `type(text)`, `press('ctrl+l')`, `scroll(direction)` and `openUrl(url)`. Input never goes through a shell. On other templates these calls fail with `DESKTOP_NOT_SUPPORTED`.

## Browsers

Lizard Browsers are Chrome in the cloud that your code drives over CDP. Not every account has them yet: without them the calls fail with `NotFoundError`. `create()` returns once Chrome runs.

```ts
import { Lizard } from '@lizard-build/sdk'
import { chromium } from 'playwright'

const lizard = new Lizard({ project: 'my-project' })
const browser = await lizard.browsers.create({ country: 'us', profile: 'new' })
try {
  const chrome = await chromium.connectOverCDP(browser.cdpUrl!)
  const page = chrome.contexts()[0].pages()[0]   // the first context holds the profile's logins
  await page.goto('https://example.com')
  await chrome.close()                           // only disconnects
} finally {
  await browser.stop()                           // saves the profile and ends the billing
}
```

```python
from lizard import Lizard
from playwright.sync_api import sync_playwright

lizard = Lizard(project="my-project")
with lizard.browsers.create(country="us", profile="new") as browser, sync_playwright() as p:  # stops it at the end
    page = p.chromium.connect_over_cdp(browser.cdp_url).contexts[0].pages[0]
    page.goto("https://example.com")
```

- Puppeteer: `puppeteer.connect({ browserWSEndpoint: browser.cdpUrl })`.
- Options of `create()` (Python in snake_case): `country` (residential proxy) or `proxy` (your own), `profile`, `size`, `timeoutMinutes` (60), `solveCaptchas` (on), `viewport`, `metadata`, `idempotencyKey`.
- `lizard.browsers`: `list`, `get`, `stop`, `countries`, `limits`, and `profiles` (`create`, `list`, `get`, `update`, `delete`). On a running browser: `getProxy()`, `rotateProxy()`, `setProxy({ country: 'de' })`, `downloads()`, `download(name)`, `upload(name, data)`.
- `cdpUrl`, `liveUrl` and `desktopUrl` hold access tokens: never log them.
- Prices, trial limits, files and CAPTCHAs are the same as in the CLI: `lizard skills get core --ref sandboxes`, section Browsers. Full guide: https://github.com/lizard-build/lizard-sdk/blob/main/docs/browsers.md

## Sandboxes for your own users

Each sandbox is its own microVM, so running every customer's code in a sandbox of its own already keeps customers apart: one project, one key limited to it, a sandbox per customer or per task tagged with `metadata` (`{ customerId }`), killed when done. That is the default.

Add a workspace and a key per customer only when customers get Lizard access of their own (their code calls Lizard, or you hand them a key). Creating workspaces needs an unscoped key; a scoped key gets 403. Run this on your trusted server:

```ts
const lizard = new Lizard({})
const workspace = await lizard.workspaces.create({ name: 'user-123' })
const project = await lizard.projects.create({ workspaceId: workspace.id, name: 'default' })
const key = await lizard.apiKeys.create({ name: 'user-123', workspaces: [workspace.id] })
// Store key.key and project.id now: the API returns the key only once.
const forUser = new Lizard({ apiKey: key.key, project: project.id })
```

```python
lizard = Lizard()
workspace = lizard.workspaces.create(name="user-123")
project = lizard.projects.create(workspace_id=workspace.id, name="default")
key = lizard.api_keys.create(name="user-123", workspaces=[workspace.id])
for_user = Lizard(api_key=key.key, project=project.id)
```

Keep `project.id`: every user's project is named `default`, so the name is ambiguous for your own key. Every user workspace bills to your account and counts toward your sandbox limits. A key without scopes reaches everything the account can; `workspaces` or `projects` limit it, and a scoped key cannot create a broader one. Scoped keys cannot see account billing (HTTP 403 `ACCOUNT_SCOPE_REQUIRED`). 

`workspaces.delete()` needs an empty workspace unless you pass `force`, and `force` removes apps, addons and projects but leaves sandboxes running and volumes and snapshots in place: kill the workspace's sandboxes and delete its volumes and snapshots first.

## Platform APIs

The same client manages the rest of Lizard: `projects`, `services` (deploy, inspect, scale, run commands), `addons` (managed databases), `secrets`, `domains`, `storage` (S3 objects), `github`, `metrics`, `workspaces`, `apiKeys` / `api_keys`, `regions`, `billing` and `volumes`. `whoami()` returns the identity behind the key. `platform` is the raw HTTP client for endpoints without a method. A config change that saved but failed to deploy raises `ConfigApplyError`: read its `result` before retrying.

## Lizard Git from code

`lizard.git` reaches Lizard Git (lizard.build/git) with the same key, which must have no scopes. Repositories are `"owner/name"`. Groups: `repos` (create, refs, tree, `file`, `raw`, `commits`, `commitFiles` / `commit_files` with `expect` and an idempotency key, `land`, `archive`, `cloneUrl`), `issues`, `pulls` (`create`, `ready`, `review`, `approve`, `lineComment`, `checks`, `merge`), `actions` (`runs`, `run`, `wait`, `fullLog`, `followLog`, `artifacts`, `downloadArtifact`, `dispatch`, `rerun`, `cancel`, `approve`; `actions.secrets`), `collaborators`, `webhooks`, `branchRules` / `branch_rules`, `labels`, `releases` (with `uploadAsset`), `statuses`, `notifications`, `tokens`. `me()` is the Lizard Git login. Set `LIZARD_GIT_URL` (or `gitUrl` / `git_url`) for another server.

```ts
await lizard.git.repos.commitFiles('me/app', { branch: 'main', message: 'CI', files: [{ path: '.lizard/workflows/ci.yml', content: yaml }] })
const run = await lizard.git.actions.wait('me/app', (await lizard.git.actions.runs('me/app')).runs[0].number)
```

## Billing from code

`billing.subscription()` returns the plan, trial and this month's usage; `billing.startCheckout()` / `start_checkout()` returns a Stripe Checkout URL for the trial or Pro, which the user finishes in a browser. `startProNow`, `cancel` and `resume` change what the account pays: call them only when the account owner asks.

## Errors

| Error | Meaning |
|---|---|
| `PaymentRequiredError` | HTTP 402: the account must start Pro, start it now, or pay an invoice. Show `message` as is and open `url`; retry after the user pays |
| `AuthenticationError` | HTTP 401 or 403: bad key, no access, or a refusal such as a volume quota, a snapshot restored outside its project (`SNAPSHOT_SCOPE`) or `ACCOUNT_SCOPE_REQUIRED`: check `code` |
| `NotFoundError` | HTTP 404 |
| `ConflictError` | HTTP 409, such as a volume name in use |
| `TimeoutError` | HTTP 408 or 504 |
| `LizardError` | Other API failures, including unsupported operations |

Each error has the HTTP `status` (`status_code` in Python) and, when the API sends one, a `code`. `kill()` returns `false` for a sandbox that is already gone. Check command exit codes and code errors separately from API errors.

Full reference: [sandboxes](https://github.com/lizard-build/lizard-sdk/blob/main/docs/sandboxes.md), [platform](https://github.com/lizard-build/lizard-sdk/blob/main/docs/platform.md), [TypeScript](https://github.com/lizard-build/lizard-sdk/blob/main/packages/js/README.md), [Python](https://github.com/lizard-build/lizard-sdk/blob/main/packages/python/README.md).
