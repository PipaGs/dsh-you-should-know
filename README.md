# Double Take

[English](./README.md) | [Russian](./README.ru.md) | [Simplified Chinese](./README.zh-CN.md) | [Spanish](./README.es.md)

[![npm package](https://img.shields.io/npm/v/dsh-double-take?label=npm)](https://www.npmjs.com/package/dsh-double-take)

A quiet, **human-only** second-opinion watcher for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

A separate reviewer model reads each completed root turn and shows a dismissible note card above the composer when the human likely missed something important; nothing enters the agent's context.

The intent mirrors Claude Code's *You Should Know*. Version `0.9.2`, MIT. Deep contracts live in [docs/reference.md](./docs/reference.md).

## What it does

After a completed root turn qualifies, the host starts at most one review job with no tools. That job may make more than one model call if a request is retried or resumes after a quota pause. The reviewer stays quiet unless it finds something material.

It runs under one of five modes: `Relaxed` (critical-only), `Balanced` (default), `Strict`, `Paranoid`, or `Custom` (uses a custom prompt). See [gates](./docs/reference.md#gates), [modes and prompts](./docs/reference.md#modes-and-prompts), and the [verdict contract](./docs/reference.md#verdict-contract).

## The human-only invariant

The plugin cannot talk to the agent: no steer, inject, follow-up, inbox, wake-up, or session-log write, and no change to the primary model context.

Notes live in host memory. Only the browser reads notes and local metrics over authenticated `/api/dsh-double-take/*` routes, including the read-only `GET`/`HEAD /api/dsh-double-take/metrics` route ([local metrics](./docs/reference.md#local-metrics), [status and self-check routes](./docs/reference.md#status-and-self-check-routes)). A source-level test (`test/invariant.test.js`) guards this boundary.

## Install from GitHub

The host and browser halves are committed `lib/*.js` built from `src/`, so installation needs no source build and runs no `prepare` or `install` hook. Install an immutable release ref:

```sh
dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.9.2
```

The pinned ref keeps install attribution; enter the same address in the Desktop **Add plugin** dialog. The bundle leaves the route automatic: the plugin discovers a DeepSeek route and a stable chat model on the first qualifying turn, or stays silent with no route.

Restart the host or let HMR reload the profile. To move to a later release, install its tag; to reinstall the same version, remove the plugin first. Details: [install attribution and route discovery](./docs/reference.md#install-attribution-and-route-discovery).

### Configure

Place one row for Double Take in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`.

Both `provider` and `model` default to **automatic** DeepSeek discovery. Setting both pins the exact pair; setting one pins that half; setting either to an empty string disables the reviewer.

A patch replaces the whole row config, so restate every key you want to keep.

```yaml
- id: double-take
  name: dsh-double-take
  config:
    provider: deepseek-official
    model: deepseek-flash
    minDeltaChars: 1200
    cooldownTurns: 5
    maxReviewerCallsPerHour: 8
```

Only a route available in the profile works; declaring a model does not make it available. The settings card covers the other fields. Full schema: [reviewer config fields](./docs/reference.md#reviewer-config-fields).

### Upgrade from You Should Know (manual migration)

> **Warning:** remove the old package before installing the new one. The new `OWNER_KEY` does not recognize the old plugin, so both reviewers can run at once.

1. Remove the old package:

   ```sh
   dsh plugin --profile <profile> remove dsh-you-should-know
   ```

2. In `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, edit the existing `you-should-know` row.
   Change `id: you-should-know` -> `id: double-take` and `name: dsh-you-should-know` -> `name: dsh-double-take`.

   Keep the whole `config` block, including `topicMemory` and update metadata, in that same row.
   Do not add a new row.

   The migrated row must carry both `id: double-take` and `name: dsh-double-take`, even if the old row omitted `name`.

3. Install the new package with the pinned add command under **Install from GitHub** above.
4. Restart the DSH host or reload the profile, then reload the browser page.

If step 2 happens before restart, the same config is read under the new row id, so saved values and topic memory survive. There is no automatic migration, no migration tool, and no fallback to the old row id; installing over the old package is not a migration.

## Using Double Take

The note card sits above the composer. **Add to chat** writes a draft and never sends it. **Dismiss**, **Knew it**, **Thanks**, and **Explain** resolve or explain a note; **History** lists stored notes. **Critical only** hides non-critical notes.

The settings card includes **Local metrics** and diagnostics; the session header shows the effective route, pending count, and session-only model and mode overrides, with **resume** after a quota pause. With no note and no history, the slot stays empty. The plugin checks for updates but never installs them. Details: [Web UI details](./docs/reference.md#web-ui-details), [adaptive cadence](./docs/reference.md#adaptive-cadence), [update checker](./docs/reference.md#update-checker).

## Local metrics and privacy

Double Take keeps always-on local metrics in this plugin's `localMetrics` field in this profile's settings row on this device; it is not device-wide. They aggregate review, Explain, note, and reaction counts, token categories, and provider stream time.
`localMetrics` and `topicMemory` are the durable fields; notes, dismissals, Explain results, and history reset with the session.
`topicMemory` stores normalized tokens reconstructed from notes you acknowledge with **Knew it**. Those tokens can reveal the acknowledged note body: joining them can reproduce the normalized body, and when a short note or CJK text normalizes to a single token, that token alone is the whole normalized body.
`localMetrics` stores no note text, source path, excerpt, prompt, or conversation, and nothing is sent as telemetry. The UI makes no saved-token, saved-time, or money claim; npm downloads and GitHub counters are not installs.

The reviewer receives only the bounded excerpt and evidence capsule: no system prompt, project instructions, tool definitions, or attachments. Notes never enter the transcript, and routes use the browser session. Details: [local metrics](./docs/reference.md#local-metrics), [limitations](./docs/reference.md#limitations).

## Limitations

- Notes, dismissals, Explain results, and history are in memory; only `topicMemory` and `localMetrics` survive a restart.
- Polling is not push: a note can take up to one interval to appear.
- There is no CLI or headless delivery.
- A reviewer note is a model output, not a verified fact.
- The session cookie is the access boundary; keep the server on loopback.
- UI and public text are English-only; documentation is translated.

Full list: [limitations](./docs/reference.md#limitations).

## Development

`src/*.ts` is the TypeScript `7.0.2` source of truth, and `lib/*.js` is its committed output. Run `npm run build` after any source edit; an install ships the committed files and never compiles them.

```sh
npm run check
npm test
npm run smoke:local
```

The suite is described in [test coverage](./docs/reference.md#test-coverage); the gate mechanics are in [development and gates](./docs/reference.md#development-and-gates).

## Documentation

Deep contracts, routes, and internals live in [docs/reference.md](./docs/reference.md), including [local metrics](./docs/reference.md#local-metrics) and [status and self-check routes](./docs/reference.md#status-and-self-check-routes). The versioned upstream baseline lives in [docs/upstream/README.md](./docs/upstream/README.md).

## Related work

[omdsh-dev/dsh-advisor](https://github.com/omdsh-dev/dsh-advisor) injects a second model's notes into the primary agent, so the agent can act on them. Double Take is human-only: its notes never enter the transcript or model context.

## License

MIT. See [LICENSE](./LICENSE).

## Repository rules

Repository-facing prose follows the project's [repository rules](./AGENTS.md), including the English-only rule. The owner permits the three translated README files as the only non-English repository prose.
