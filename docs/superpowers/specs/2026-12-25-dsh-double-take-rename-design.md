# Design: rename `dsh-you-should-know` to Double Take (`dsh-double-take`)

**Status: approved by the owner on 2026-12-25; storage-key decision revised on 2026-12-25; npm publication added on 2026-12-26.**
On 2026-12-25 the owner accepted the brand **Double Take** and the package name
`dsh-double-take`: "давай Double Take (dsh-double-take)". The owner then approved the
full move (`rename_scope` = "Да, весь переезд"). The owner later replaced the earlier
`storage_identity` choice with the new key scheme: "для новой схемы ключей всё делаем
по-новому" (section 11). On 2026-12-26 the owner added npm publication as a release-stage
requirement (section 8.1). Tags mark who owns each item.

Observation baseline: repository `PipaGs/dsh-you-should-know`, branch
`ysk-double-take`, base commit `8c8b033c8e23e2f882c2bca1dec457dcbd993a93` (clean v0.7.0
merge), read on 2026-12-25.

## 0. Provenance

| Tag | Meaning |
| --- | --- |
| `[OWNER]` | Approved by the owner; binding. |
| `[UNVERIFIED]` | Reported but not verified in this session. |

| Decision | Status |
| --- | --- |
| Brand **Double Take** | `[OWNER]`, 2026-12-25 |
| Package name `dsh-double-take` | `[OWNER]`, 2026-12-25 |
| Release 0.8.0 | `[OWNER]`, 2026-12-25 |
| Move settings row id and default rowId to `double-take`, and OWNER_KEY to `Symbol.for('dsh-double-take.reviewer-owner')` | `[OWNER]`, 2026-12-25 |
| Rename plugin names, route namespace, slot ids, mode radio name, log and effect labels | `[OWNER]`, 2026-12-25 |
| No old-route aliases; restart and page reload after the switch | `[OWNER]`, 2026-12-25 |
| The user edits both `id` and `name` in the same profile row; no automatic migration, no fallback to the old id | `[OWNER]`, 2026-12-25 |
| Remove the old package before installing the new one | `[OWNER]`, 2026-12-25 |
| Rename the GitHub repository to `PipaGs/dsh-double-take` | `[OWNER]`, 2026-12-25 |
| Publish `dsh-double-take@0.8.0` to the public npm registry after the gates and GitHub release; verify the registry artifact | `[OWNER]`, 2026-12-26 |
| Historical docs and the upstream feature name stay as written | Constraint, `AGENTS.md:39-50` |

Context: an earlier note to the owner said a full move touches package/repo, settings
row id, API routes, module id, and would be 0.8.0. This design first kept the row id
and the compact ownership key. The owner then replaced that choice: the row id,
default rowId, and OWNER_KEY all move to the new scheme. Existing settings survive
only through the documented manual migration (section 7.2); the release is 0.8.0.

## 1. Intent

Rename the product and every technical name that a user or the host can observe,
without changing behaviour. Double Take stays a quiet, human-only second-opinion
reviewer. A new install uses `dsh-double-take`. Existing configuration survives only
through one documented profile edit of both `id` and `name`, not automatically.

## 2. Goals

- G1. The visible brand is **Double Take**: card titles, digest heading, settings heading, aria labels, README, and reference docs.
- G2. The package and its technical identifiers move to the new names: package name, repository metadata, host plugin name, client module id, route namespace, slot ids, mode radio name, log prefix, update repository, install smokes, settings row id and default rowId (`double-take`), and OWNER_KEY (`Symbol.for('dsh-double-take.reviewer-owner')`).
- G3. One minor release, 0.8.0, carries the rename.
- G4. Existing users can keep their saved config, update metadata, and `topicMemory` by changing both the row `id` and `name` in their profile override.
- G5. Current docs describe the new name. Historical evidence and the Claude Code feature name stay intact.
- G6. After the rename is implemented, the four mandatory gates pass, and the GitHub rename and 0.8.0 release exist, publish `dsh-double-take@0.8.0` to the public npm registry and verify the registry artifact. This is a release-stage step, not a code behaviour.

## 3. Non-goals

- No behaviour change: gating, reviewer calls, budgets, defaults, route payloads, config schema, and UI actions stay identical.
- No change to config keys or persisted values inside the row.
- No automatic fallback to the old row id, no automatic migration, no migration tool, no host API change, and no profile-file access from plugin code.
- No old-route aliases and no supported coexistence as a migration path.
- No rewrite of historical reports, upstream baseline, old specs or plans, or git history. No rename of Claude Code's own feature name.
- No new dependency, export, setting, or threshold.
- No package content, files, or `exports` change for npm publication; no credentials or authentication mechanics are part of this design.

## 4. Invariants

- I1. Human-only: no agent steering, injection, inbox, transcript write, or model context change. `test/invariant.test.js` forbidden shapes stay absent from `lib/*.js`.
- I2. Durable state uses only the host settings service on row `double-take`.
- I3. An old override never matches the new row; the plugin starts with defaults and never crashes. Missing fields keep defaults.
- I4. `src/*.ts` and committed `lib/*.js` change together; no hand-edited `lib`; typecheck has zero diagnostics.
- I5. The `exports` map and the `dsh` manifest block (`package.json:24-30,54-67`) are unaffected by the package name.
- I6. After the change, one name is used for one thing on shipped surfaces. Old names remain only in migration text and historical artifacts (section 6).

## 5. Naming map

These mappings are approved with this design. Line numbers refer to the baseline commit.

| Surface | Now | After rename |
| --- | --- | --- |
| Package name (`package.json:2`) | `dsh-you-should-know` | `dsh-double-take` |
| Version (`package.json:3`, `src/index.ts:129`) | `0.7.0` | `0.8.0` |
| repository/homepage/bugs (`package.json:7-14`) | `PipaGs/dsh-you-should-know` | `PipaGs/dsh-double-take` |
| Host plugin export name (`src/index.ts:125`) | `dsh-you-should-know` | `dsh-double-take` |
| Client module loader id (`src/client.ts:11`) | `dsh-you-should-know` | `dsh-double-take` |
| Client plugin name (`src/client.ts:2841`) | `dsh-you-should-know` | `dsh-double-take` |
| Client route URLs (`src/client.ts:37-44`) | `api/dsh-you-should-know/*` | `api/dsh-double-take/*` |
| Host route paths (`src/self-check.ts:27,41-51`) | `/api/dsh-you-should-know/*` | `/api/dsh-double-take/*` |
| Log prefix (`src/index.ts:210`) | `[dsh-you-should-know]` | `[dsh-double-take]` |
| Effect labels (`src/index.ts:386,495`) | `dsh-you-should-know: ...` | `dsh-double-take: ...` |
| Dock slot id (`src/client.ts:2857`) | `you-should-know` | `double-take` |
| Config slot key (`src/client.ts:2884`) | `dsh-you-should-know` | `dsh-double-take` |
| Header action id (`src/client.ts:2895`) | `dsh-you-should-know` | `dsh-double-take` |
| Settings row id (`src/index.ts:176`) | `you-should-know` | `double-take` |
| Default config rowId (`src/core.ts:3594`) | `you-should-know` | `double-take` |
| Ownership key (`src/index.ts:184`) | `Symbol.for('dsh-you-should-know.reviewer-owner')` | `Symbol.for('dsh-double-take.reviewer-owner')` |
| Bundle patch row id (`cordis.patch.yml:36`, example `:17`) | `you-should-know` | `double-take` |
| README/docs config examples and row id references | `you-should-know` | `double-take` |
| Mode radio group (`src/client.ts:2402,2412`) | `you-should-know-mode` | `double-take-mode` |
| Update repository (`src/update.ts:23`) | `PipaGs/dsh-you-should-know` | `PipaGs/dsh-double-take` |
| Bundle patch row name (`cordis.patch.yml:37`, example `:18`) | `dsh-you-should-know` | `dsh-double-take` |
| Install/repo scripts (`scripts/install-smoke.mjs:26`, `scripts/local-install-smoke.mjs:33,45,210,315`, `scripts/note-voice-eval-deepseek.mjs:36`) | old name | new name |
| Module header comments (`src/runtime.ts:1`, `src/review-profile.ts:1`, `src/update.ts:1`, `src/core.ts:1`) | old name | new name |

The host route table registers nine paths: notes, history, dismiss, status, session,
explain, config, update, self-check (`src/self-check.ts:41-51`). The client calls eight
of them (`src/client.ts:37-44`). `ROUTE_CAPABILITIES`, registration, and diagnostics
must all move to `/api/dsh-double-take/*` together.

Brand copy becomes **Double Take**: aria labels `src/client.ts:1137,1959`; card title
`You should know` and `You should know · critical` at `:1179`; digest heading
`You should know · N notes on <path>` at `:1978`; settings heading `You Should Know`
at `:2395`; README title `README.md:1`, product references in `README.md`, and
`docs/reference.md` where they describe the current product. Historical quotes and
the upstream feature name do not change.

## 6. What still stays stable and why

- The config schema and every persisted key stay: provider/model pins, reviewer mode,
  instructions, cadence values, update fields, and `topicMemory` (`src/index.ts:145-168`).
  The row moves to `id: double-take`; the values inside it do not change.
- The `exports` map and the `dsh` manifest block stay (`package.json:24-30,54-67`).
- Historical docs stay byte-identical: `docs/harness-reports/**` (about 1815 old-name
  hits), `docs/upstream/**` (old baseline metadata and ledger), and old
  `docs/superpowers/specs` and plans. `AGENTS.md:39-50` forbids silent rewriting.
- Claude Code's upstream feature name **You should know** stays in `README.md:7`,
  `docs/upstream/README.md:1-3`, and workflow/ledger quotes and evidence.
- Old row id and name values appear only in migration text and historical artifacts;
  runtime code, config examples, and current-product docs use the new values.

## 7. Migration and compatibility

### 7.1 Why the profile override id and name must change

Patch matching requires both `id` and `name` when the override has a `name`
(`cordis-plugin-include/src/patch.ts:136-158`; `config-editor/src/index.ts:363-370`).
An `id` mismatch does not match; a name mismatch is skipped. The settings editor writes
`{ id, name: entry.options.name, config }` (`dsh-config-editor/src/index.ts:236-251`).
The observed desktop override (`~/.dsh/profiles/desktop/cordis.patch.yml:29-46`) carries
`id: you-should-know`, `name: dsh-you-should-know`, and state that includes `topicMemory`.

A new bundle row has `id: double-take` and `name: dsh-double-take`. If the user's
override keeps the old `id` or the old `name`, it does not match the new row. The
plugin has no fallback to the old id; it starts from bundle defaults. The saved config,
update metadata, and `topicMemory` would then be unread, although the bytes remain in
the profile file. This is not automatic data loss, but the user sees defaults until
both fields match the new row. Both fields must be set, even if the old override
omitted `name`.

There is no supported way to repair this from the plugin. The settings namespace is the
entry id, so the row id change also renames the namespace to `double-take`. The installed host
(0.3.0-rc.5) settings service has `describe()`, `update(ns, patch, expectedRevision?)`, `replace()`,
`mutate()`, `writable`, `documentPath`, and `prepareDocument()`. It has no get/list/read-by-inactive-row call.
`describe()` projects only active configurable entries. `update`, `replace`, and `mutate` require an active
entry and throw `No configurable plugin entry "<ns>"`. Plugin removal also cleans no settings:
`dsh-plugin-manager/src/index.ts:1227-1258` only deselects the bundle and runs `pnpm remove`. Therefore the
`id` and `name` edit is a documented user step. Package code must not read or write profile files directly.

### 7.2 Exact user steps after 0.8.0 exists

> **Warning:** remove the old package before installing the new one. The new
> `OWNER_KEY` does not recognize the old plugin, so both reviewers can run at once.

1. Remove the old package:
   `dsh plugin --profile <profile> remove dsh-you-should-know`.
2. In `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, edit the existing
   `you-should-know` row. Change both fields:
   - `id: you-should-know` -> `id: double-take`
   - `name: dsh-you-should-know` -> `name: dsh-double-take`
   Keep the whole `config` block, including `topicMemory` and update metadata, in that
   same row. Do not add a new row. The migrated row must carry both `id: double-take`
   and `name: dsh-double-take`, even if the old row omitted `name`.
3. Add the new pinned package:
   `dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.8.0`.
4. Restart the DSH host or reload the profile, then reload the browser page.

If the user performs step 2 before restarting, the same config is read under the new
row id, so saved values and topic memory survive. There is no automatic migration, no
migration tool, and no fallback to the old row id. Installing the new package over the
old one is not a migration; step 1 is mandatory.

### 7.3 Routes, HMR, and old pages

The host route registry keys exact paths and rejects a duplicate exact path. The new
namespace is `/api/dsh-double-take/*`. No old-route aliases will be registered. After
the switch, a browser tab still running the old client bundle calls the old paths and
receives 404 until the user reloads. A clean HMR drains the old fiber, but the old
module graph ignores the new graph until the page reloads. The instructions therefore
require a host restart or profile reload plus a page reload. During a brief coexistence
the two namespaces differ, so routes do not collide. But the new `OWNER_KEY` does not
see the old plugin and the row ids differ, so both reviewers can run. Removing the old
package before installing the new one is mandatory (section 7.2 step 1).

### 7.4 Repository name and links

The GitHub repository is renamed to `PipaGs/dsh-double-take`. Update
`package.json` repository/homepage/bugs, `UPDATE_REPO`, install smokes, README install
addresses, and update-checker tests. Old GitHub URLs redirect. Current docs use only
the new URL except where the migration steps name the old package, old row id, old name, and old route.
Whether the old release tags stay reachable through the redirect is `[UNVERIFIED]`.

## 8. Tests and acceptance

Rename acceptance:

- A1. `package.json:2` is `dsh-double-take`, version is `0.8.0`, and repository/homepage/bugs name the new repository. `exports` and `dsh` block unchanged.
- A2. Host export name (`src/index.ts:125`), client module id (`src/client.ts:11`), client plugin name (`:2841`), dock slot id (`:2857`), config slot key (`:2884`), header action id (`:2895`), and radio group name (`:2402,2412`) use the new values.
- A3. Client URLs and `ROUTE_CAPABILITIES` use `/api/dsh-double-take/*`; the self-check reports the same nine paths; no old path is registered.
- A4. `ROW_ID` and the `src/core.ts:3594` default rowId are `double-take`; `OWNER_KEY` is `Symbol.for('dsh-double-take.reviewer-owner')`; config/update tests prove writes go to row `double-take`; no runtime fallback to the old row id exists.
- A5. Visible brand copy says **Double Take**; the old brand remains only in historical docs, upstream quotes, and migration text.
- A6. README and `docs/reference.md` show the new name, install address, routes, row id `double-take` in config examples, and version. README contains the exact migration steps from section 7.2, requires both `id: double-take` and `name: dsh-double-take`, and carries the remove-first warning.
- A7. Historical docs and upstream naming are byte-unchanged.
- A8. Version mirrors and gates pass (below).
- A9. No old namespace (`you-should-know` or `dsh-you-should-know`) remains in working code or current-product docs; only migration text and historical artifacts keep it.
- A10. After the four mandatory gates and the GitHub rename and 0.8.0 release, `dsh-double-take@0.8.0` is published to the public npm registry and the registry artifact is verified; publication changes no package content, files, or exports and uses only the new name.

Tests that assert old package names, routes, slot ids, or version literals must be
updated. The 16 affected files include `client-ui`, `client-hooks`, `plugin`, `core`,
`config`, `self-check`, `invariant`, `update`, `feedback-route`, `install-discovery`,
`release-consistency`, `release-notes-consistency`, and `upstream-ledger`. A test that
asserts a historical artifact's old name stays. Version literals also live at
`test/release-consistency.test.js:40-41`, `test/update-route.test.js:257`,
`test/invariant.test.js:192`, and `test/plugin.test.js:399-401`; the README status line
and self-check examples carry them too.

For the new keys, the matrix must cover row id and default rowId `double-take`;
`OWNER_KEY` literally `Symbol.for('dsh-double-take.reviewer-owner')`; no runtime
fallback to the old row id; config and update writes on row `double-take`; no old
namespace in working code; and README migration text requiring both `id` and `name`
plus the remove-first warning.

Release gate for 0.8.0: `release-consistency` currently has `CURRENT = '0.7.0'` and
`PREVIOUS = '0.6.0'` (`test/release-consistency.test.js:40-41`). Set them to `'0.8.0'`
and `'0.7.0'`; this is one allowed minor step. The gate scans only four released
artifacts and excludes historical reports and the upstream baseline. There is no
round-number gate.

Mandatory verification commands: `npm run build` then `npm run check`, `npm test`,
`npm run smoke:local`, and `git diff --check`. `lib/**/*.js` must be the fresh build
output of the edited `src/**/*.ts`. Implementation check, not a gate: after the
repository rename, run `npm run smoke:install` when network permits and report it.
It verifies that a `github:` install attributes to the new name.

### 8.1 npm publication (release stage)

`[OWNER]`, 2026-12-26: after the rename implementation and the four mandatory gates
pass, and after the GitHub rename and 0.8.0 release, publish `dsh-double-take@0.8.0` to
the public npm registry and verify the registry artifact. Publication is a release-stage
step, not a new code behaviour. Package content, files, and exports do not change for
it. This supersedes the earlier record that no npm publish was planned.

A precheck on 2026-12-26 returned HTTP 404 for `registry.npmjs.org/dsh-double-take`;
the name is available. The old name `dsh-you-should-know` on npm belongs to an
unrelated package owner (maintainer `lolipop-1x1`). Publish only under the new name.
Credentials and authentication are outside this design; do not assume the npm CLI is
authenticated.

## 9. Implementation order (high level, not a task plan)

1. Rename package and repository metadata, then the shipped identifiers and brand copy
   in `src/**`, `cordis.patch.yml`, and scripts, including row id `double-take`, default
   rowId, new `OWNER_KEY`, config examples, and docs row ids. Keep section 6 values stable.
2. Rebuild `lib/**/*.js` from source. Do not hand-edit it.
3. Update tests, version mirrors, and release-consistency pins; update current docs and
   add the migration steps. Leave history and upstream text alone.
4. Run the four mandatory gates; after they pass, rename the repository and publish the 0.8.0 GitHub release.
5. After the release, publish `dsh-double-take@0.8.0` to the public npm registry and verify the registry artifact.

## 10. Risks and resolved questions

- R1 (high). A user who skips the edit or changes only `name` (not `id`) sees defaults.
  There is no fallback to the old id. Mitigation: exact steps in README, both fields
  shown explicitly, and a review of the migration text against the host matcher.
- R2. A stale page gets 404 from the old route namespace until reload. Mitigation:
  explicit restart plus page reload in migration instructions.
- R3. A partial rename leaves mixed names in routes, slot ids, and tests. Mitigation:
  the naming map and acceptance checks.
- R4 (high). If the old package is not removed first, the new `OWNER_KEY` does not see
  it and the row ids differ, so two reviewers can run at once. Mitigation: the
  remove-first warning in README (section 7.2 step 1).
- R5. Hard-coded old names in tests may look like regressions. Only current-product
  assertions change; historical artifact assertions stay.
- R6. GitHub redirect behavior for old clone/tag URLs or update checks is `[UNVERIFIED]`.
  The update checker switches to the new repository constant.
- Q1 (resolved). The repository is renamed to `PipaGs/dsh-double-take` in this change. `[OWNER]`
- Q2 (resolved). The new tag lives in the renamed repository; old tags are kept; no history rewrite. `[OWNER]`
- Q3 (implementation check). After the repository rename, run `npm run smoke:install` when network permits and report it. It is not one of the four mandatory gates.

## 11. Owner confirmations

On 2026-12-25 the owner initially approved the design with two selections:

- `rename_scope`: "Да, весь переезд" — the full move, including the GitHub repository rename, 0.8.0, routes without aliases, and the manual migration.
- `storage_identity`: "Оставить как в дизайне" — keep the storage identity as designed (the earlier "keep the compact key as is" answer). **This choice was replaced on 2026-12-25.** The owner's current answer is "для новой схемы ключей всё делаем по-новому": ROW_ID and default rowId become `double-take`; OWNER_KEY becomes `Symbol.for('dsh-double-take.reviewer-owner')`; existing settings migrate only by editing both `id` and `name` in the same profile row; no fallback to the old id exists; the old package must be removed before the new one is installed.

The current owner decision is the new key scheme, `[OWNER]`, 2026-12-25.

On 2026-12-26 the owner added: "и в npm выкладывай" — publish `dsh-double-take@0.8.0` to the public npm registry after implementation, the four mandatory gates, and the GitHub rename and 0.8.0 release; verify the registry artifact. This supersedes the earlier record that no npm publish was planned.

All other details belong to the approved design; this record does not claim separate owner selections for them.
