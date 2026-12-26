# Lizard Browsers in depth

A Lizard browser is Chrome in the cloud that your code drives over CDP. It can go out through a residential IP, it solves common CAPTCHAs, it keeps logins in a profile, and your user can watch it and take over. From your own product through Lizard SDK: `lizard skills get core --ref sdk`, section Browsers.

## Contents

- [Commands](#commands)
- [Working on a task](#working-on-a-task)
- [A step](#a-step)
- [Where it goes out from](#where-it-goes-out-from)
- [Profiles (logins)](#profiles-logins)
- [CAPTCHAs](#captchas)
- [Files](#files)
- [Time limit and price](#time-limit-and-price)
- [Pro trial](#pro-trial)
- [Labels and retries](#labels-and-retries)
- [Screen size](#screen-size)
- [Errors](#errors)

## Commands

```
lizard browser launch --json                              # `id`, `cdpUrl`, `liveUrl` in the answer; takes 2 to 15 s
lizard browser launch --country us --profile new --json   # residential proxy in the US, a new saved profile
lizard browser launch --proxy http://user:pass@host:port  # your own proxy instead
lizard browser launch --size large                        # small, medium (default), large or big (16 vCPU, 32 GB; paid plans)
lizard browser list --status running                      # never prints the URLs
lizard browser show <id>                                  # URLs, cost so far, proxy traffic
lizard browser cdp <id>                                   # only the CDP URL, for scripts: $(lizard browser cdp <id>)
lizard browser open <id>                                  # the live view in the user's web browser (prints the URL without a display)
lizard browser proxy <id>                                 # how it goes out and its IP; --rotate, --country, --url, --direct change it
lizard browser stop <id>                                  # saves the profile, then stops
lizard browser downloads <id>                             # what it downloaded; `browser download <id> <name> [-o path|-]` saves one
lizard browser upload <id> ./invoice.pdf                  # up to 25 MB; prints the file's path on the browser's machine
lizard browser limits                                     # running browsers and the account limit they count toward
lizard browser profile list                               # create, show, update, rename, delete too
```

`cdpUrl`, `liveUrl` and `desktopUrl` hold access tokens: whoever has one controls the browser. Give `liveUrl` to your user only, and keep all three out of logs, issues and public chats.

## Working on a task

1. Launch one browser and give your user its `liveUrl` right away, so that they can watch and take over.
2. Keep that browser for the whole task and connect to it again for each step. Its tabs stay open when your script ends, so the next script goes on from there.
3. Look at the page, its text or a screenshot, before every step. Do not guess.
4. If a site needs a login, a code or a decision, ask your user. They can do it themselves in the live view.
5. Stop the browser when you are done, also when something failed: `lizard browser stop <id>`.

## A step

A step is a short script. Any CDP client works; with Playwright (`npm install playwright-core`, no browser download):

```js
// CDP_URL="$(lizard browser cdp <id>)" node step.mjs
import { chromium } from 'playwright-core'

const chrome = await chromium.connectOverCDP(process.env.CDP_URL)
const page = chrome.contexts()[0].pages()[0]   // the tab that is open, not a new context
await page.goto('https://example.com')         // leave this out in the next step
console.log((await page.innerText('body')).slice(0, 3000))
await page.screenshot({ path: 'page.png' })
await chrome.close()                           // only disconnects
```

The browser's own context, `contexts()[0]`, holds the profile's logins; one made with `newContext()` starts empty and is not saved.

- Puppeteer: `puppeteer.connect({ browserWSEndpoint: cdpUrl })`.
- Python and plain HTTP: https://lizard.build/browsers.md.
- Without code: `agent-browser --cdp "$(lizard browser cdp <id>)" snapshot -i` lists the page's links and fields with refs, then `click @e1` or `fill @e2 "text"`.

## Where it goes out from

Without a proxy, sites see a data center address, and many refuse it or ask for a CAPTCHA. Residential traffic costs money, so use `--country` where the site needs it, not by default.

- `launch --country <cc>` goes out through a residential address there (`lizard browser countries` lists them); `launch --proxy <url>` through your own proxy. One of the two, not both.
- `--no-country` goes out directly even when the profile has a country.
- On a running browser: `lizard browser proxy <id> --rotate` gives a new address in the same country, `--country de` another country, `--url <url>` your own proxy, `--direct` none.
- `COUNTRY_NOT_AVAILABLE`: no residential address there right now. Try once more, then another country if the task allows it, or ask the user. Do not go on without the proxy unasked: the site then sees a data center address.

## Profiles (logins)

- `launch --profile new` makes a profile with a random name (`profileName` in the answer). Pass that name next time and the same cookies, logins and fingerprint are back.
- `--profile <name>` needs a profile that exists. One running browser can use a profile at a time (`PROFILE_IN_USE`).
- `lizard browser stop` saves the profile first.
- `profile create shop --country de` and `profile update shop --country us|--no-country` set where a profile's browsers go out from when `launch` names no place.

## CAPTCHAs

reCAPTCHA v2 and Turnstile are solved for you unless you pass `--no-captcha`, which can take up to 90 seconds. Before you submit, wait until the field `g-recaptcha-response` or `cf-turnstile-response` has a value. hCaptcha is not solved: ask your user to do it in the live view.

## Files

- **From the browser:** Playwright's `download.saveAs()` cannot reach the browser's disk: use `lizard browser downloads` and `download`.
- **To the browser:** Playwright's `setInputFiles` sends local files by itself, so it needs no upload. Puppeteer takes the path that `lizard browser upload` prints: `input.uploadFile(path)`; so does CDP `DOM.setFileInputFiles`.

## Time limit and price

- The browser is billed until `lizard browser stop` or its time limit (`--timeout`, 1 hour by default, `0` = none), not until your script ends. `lizard sandbox timeout <id> 30m` gives a running browser a new limit, counted from now.
- Prices are those of a sandbox of the same size (`-s small|medium|large|big`, medium by default).
- Residential proxy traffic is billed per GB on top, sent and received; `lizard browser countries` prints the price. Your own proxy and no proxy cost nothing extra.

## Pro trial

One Small and one Medium browser at a time, each for up to an hour, and 100 MB of residential proxy traffic in all. Once it is used the proxy stops until the first payment: `launch --country` answers `TRIAL_PROXY_USED`, and in running browsers pages stop loading and `show --json` has `proxyStopped: true`. Tell the user. `launch --no-country`, `--proxy <url>` and, in a running browser, `lizard browser proxy <id> --direct` still work.

## Labels and retries

- `launch --label job=crawl-42` (repeat for more, up to 10), then `list --label job=crawl-42` (all must match). `list` gives 50 a page: `--all` follows every page, or pass `nextCursor` back with `--cursor`.
- `launch --idempotency-key <key>`: a retry with the same key within 24 h answers the first launch's browser, even one that is stopped by now (check `status`), and starts no second one.
- Ctrl-C or SIGTERM while `launch` waits stops the browser again (exit code `5`, `CANCELLED`); with an idempotency key it stays running.

## Screen size

Pages always render at `--viewport` (1920x1080 by default). `--no-fixed-viewport` lets your code emulate another size, `--allow-resizing` lets it resize the window (sites can notice).

## Errors

| Code | What to do |
|---|---|
| `BROWSERS_NOT_AVAILABLE` | This account does not have Lizard Browsers yet. Tell the user |
| `COUNTRY_NOT_AVAILABLE` | See [Where it goes out from](#where-it-goes-out-from) |
| `TRIAL_PROXY_USED` | See [Pro trial](#pro-trial) |
| `PROFILE_IN_USE` | Another browser runs with this profile: stop it, or launch with another one. Right after a stop, try again in a few seconds |
| `PROXY_NOT_CONFIGURED` | Lizard's residential proxies are not available right now. `--proxy` and no proxy still work; ask your user first |
| `PROXY_NOT_WORKING` | Nothing answers through your own proxy: check its address, port, user name and password |
| `BROWSER_START_FAILED` | Launch again once |
