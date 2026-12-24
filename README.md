<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="banner-dark.png" />
    <img src="banner.png" alt="Better Playwriter" width="400" />
  </picture>
</div>

# Better Playwriter

Control your Chrome tabs with Playwright from a CLI or MCP client. The extension connects the tabs you enable to a local relay. Better Playwriter is a fork of [Playwriter](https://github.com/remorses/playwriter).

## Installation

1. Install the **Better Playwriter** extension from its Chrome Web Store listing when available. Until then, extract the Better Playwriter ZIP from this repository's GitHub Releases, or [build it from source](#build-from-source). To load an extracted build, open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**.
2. Install the CLI once the package is published, or link it from a source checkout as shown below.

   ```bash
   npm install -g better-playwriter
   ```

3. Open a tab and click the extension icon. It turns green when the CLI starts the relay and the tab connects.

If you want a separate browser, `better-playwriter browser start` launches Chrome for Testing or Chromium with the bundled extension. For automated tests with no browser window, use `better-playwriter browser install` and `better-playwriter session new --browser headless`.

## First session

To open a tab in an existing macOS Chrome profile, use `better-playwriter browser open https://example.com --profile Work` with the exact profile name shown in Chrome. Omit the URL for a blank tab.

```bash
better-playwriter session new --tab-group docs
better-playwriter -s 1 -e 'state.page = await context.newPage(); await state.page.goto("https://example.com")'
better-playwriter -s 1 -e 'console.log(await snapshot({ page: state.page }))'
```

Replace `1` with the session ID returned by `session new`. Each session has its own `state` and sees the tabs it creates plus tabs the user has made available. On macOS, `better-playwriter browser list` reads Chrome profile names through the built-in Accessibility API and caches them. Grant Accessibility access to the app running the CLI and use `better-playwriter browser identify` to refresh the names. `better-playwriter session new --browser <name>` checks the current Chrome name before selecting it. Use the browser key on other platforms, for remote relays, or when a name is unavailable or ambiguous.

`better-playwriter session list` shows groups, tab counts and idle times. `better-playwriter session prune --idle 60` ends local extension sessions idle for at least 60 minutes. Use `--release-created-tabs` to keep their tabs open and ungrouped, or `--close-created-tabs` to close tabs the sessions created. The relay restores local CLI and MCP sessions after it restarts, keeping IDs and tab assignments while clearing JavaScript state.

Right-click the extension icon on an attached tab you opened and choose **Assign tab to session** to give it to one local session. Ending the session returns the tab to the shared pool and keeps it open. The icon shows **RUN** or **WAIT** while an agent is working in that tab or waiting for you. Use **Stop agent** from the same menu to interrupt a run.

Manually enabling the extension on an HTTP(S) tab remembers its site in that Chrome profile. Manage masks such as `http://localhost:3000*` in the extension options. A mask is scoped to the same scheme, host and port.

## Use with an agent or SDK

- **CLI** — Run `better-playwriter skill` for agent instructions, commands, locator tips, and examples.
- **MCP** — See [MCP setup](./MCP.md) for client configuration and session tools.
- **Node.js** — Import `connectViaExtension` from `better-playwriter` to use the Playwright API in a script. See the [session and SDK reference](./website/src/pages/docs/sessions.mdx).

## Build from source

Use Node.js, pnpm, Bun, and Git with submodule support. From the repository root:

```bash
pnpm bootstrap
pnpm build
node ./playwriter/bin.js --help
```

The root driver builds include the downstream CDP session lifetime patch. For a driver release, build with `pnpm playwright:build`, then pack the built core with `pnpm --filter @xmorse/playwright-core pack --pack-destination <output-directory>`. Publish that tarball with `pnpm publish <tarball>`. Publishing from the submodule directory runs its stock build again.

Load `extension/dist` as an unpacked extension. To put `better-playwriter` on your `PATH`, run `npm link` from `playwriter/`. The [Chrome Web Store runbook](./docs/chrome-web-store.md) covers packaging, the first submission, and automated updates.

Run the [local performance benchmark](benchmarks/local/README.md) to measure the relay, executor and extension together in a temporary browser profile.

## Local data and remote connections

The fork's default relay port is `19989` and its data directory is `~/.better-playwriter`. `better-playwriter logfile` shows the relay and CDP log paths. Logs, screenshots, and recordings can contain data from the browser. Keep them private.

Run `better-playwriter doctor` to check the relay, attached profiles and tabs, and optional local tools. Use `--browser <key>` for a specific profile or `--json` for machine-readable output.

Run `better-playwriter diagnostics` for local latency and error counts over the last 24 hours. Use `better-playwriter diagnostics --hours 2 --json` to analyze a shorter window, even after the relay stops. The report groups calls by operation and extension instance, shows p50, p95 and maximum duration, and lists the 20 most recent problems. Compare `execute.queue` with total `execute` time to spot time spent waiting for the session. Tool durations such as `click` and `snapshot` are part of the total.

Execute timeout counts appear under `executeTimeouts` in JSON and as `execute timeout` lines in text. Each group shows the effective requested execute limit as a bucket and the confirmed stage (`connection`, `action`, or `script_watchdog`). Unattributed timeouts, including older records, appear under `unknown`. For a confirmed action timeout, the report also shows the fixed action name (such as `click`), never selectors, arguments, or page text. The requested limit may differ from the deadline that fired. A recent execute with `cancelled` and stage `queue` was cancelled before dispatch. `execute.queue` timings count executions that started.

Extension command errors appear under `extensionCommandErrors` in JSON and as `extension command` lines in text. Counts are diagnostic events and one run can produce several. Command names and protocol codes come from fixed lists, with `unknown` for unrecognized values and missing fields in older records. A timeout has code `timeout` or outcome `timeout`.

For each Better Playwriter connection, `extension.ready` measures the time from the relay accepting its socket until the extension reports its tabs ready. Older extensions report `unconfirmed`. A wait longer than ten seconds, a disconnect before readiness, and a later successful readiness each have distinct events. Startup inside Chrome before the connection reaches the relay is outside this measurement. Instance labels survive reconnects within one relay process and change after a relay restart.

The relay writes these events only to its local data directory under `diagnostics/relay-<port>.jsonl`. It keeps the current and preceding files (about 4 MiB total per port) and writes in batches once per second. The report shows dropped events when storage fails or its 512-event buffer fills. Recorded fields are timestamps, fixed operation and outcome names, durations, fixed timeout buckets and stages, allowed extension command names and codes, numeric versions, local instance labels and loss counts. To switch collection off, set `BETTER_PLAYWRITER_LOCAL_DIAGNOSTICS=0` before starting the relay.

The default setup uses a local relay with usage telemetry disabled. For managed browsers, provision one with your provider and connect over [direct CDP](./website/src/pages/docs/cloud-browsers.mdx). Browser sharing requires an explicit service URL. For token-protected access to a relay you run, see [Remote access](./docs/remote-access.md). See [Security](./SECURITY.md) for the scope of browser sharing and how to revoke it.

## License

See [LICENSE](./LICENSE). Upstream Playwriter notices remain with the relevant code.
