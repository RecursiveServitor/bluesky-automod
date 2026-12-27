# Bluesky personal automod

A Linux command-line tool that evaluates local rules and creates ordinary, individual Bluesky blocks. The rules, reasons and ownership ledger live on your machine. Bluesky publishes the resulting direct blocks as normal public records. A rule using `likesOf` requests the liker list for the specified public post from Bluesky’s public API without signing in.

## Run it

You’ll need Node.js 22.13 or later, Bash and `flock` from util-linux. The standalone tool uses Node’s built-in SQLite and has no package installation step.

1. Copy the sample to a local rules file and fill in your account DID, handle and actual HTTPS PDS origin. The DID document’s `#atproto_pds` service entry gives the PDS origin. The handle is used for sign-in and the returned DID is checked before any write.
2. Add target DIDs to `subjects`, or add canonical AT post URIs to `likesOf`. A post URI has this form: `at://did:plc:AUTHOR/app.bsky.feed.post/RECORD_KEY`. Each account can match multiple rules. The top-level `allow` array takes priority over all rules.
3. Preview the changes, then explicitly apply them using a Bluesky app password.

```bash
install -m 600 rules.example.json rules.json
# After filling in rules.json:
./automod plan
read -rsp 'Bluesky app password: ' automod_password
printf '\n'
BSKY_AUTOMOD_APP_PASSWORD="$automod_password" ./automod apply
unset automod_password
```

The password and session tokens stay in memory. Preview requires no app password. Each apply evaluates the rules again. Removing a subject from the rules or adding it to `allow` stops further creation for that subject. Existing tool-owned blocks stay until you explicitly opt into pruning.

```bash
./automod plan --prune
# With BSKY_AUTOMOD_APP_PASSWORD supplied as above:
./automod apply --prune
```

## Ownership and manual overrides

- An existing direct block satisfies a matching rule and stays outside the tool’s ownership. A Bluesky list subscription is a separate kind of block relationship.
- Before creating a block, the tool saves its record key and intended value locally. On a successful write it saves the record URI’s key and content ID. After an interrupted write it checks that exact record; an ambiguous result becomes a hold. Creates compare against the repository revision seen during inventory so a concurrent manual block can’t silently become a duplicate.
- Pruning checks the exact owned record URI and content ID. The PDS rejects the delete if the repository or record changed. If an owned block was manually removed or replaced, the account goes on hold. An existing manual block observed during an apply also goes on hold if it disappears while a rule still matches.
- Run `./automod keep DID` to relinquish ownership and preserve a block through future pruning. Run `./automod resume DID` to clear a hold. A pending request whose result is still ambiguous can retain its hold or pending status until it is reconciled.
- Standalone runtime state lives in `state.sqlite3` under `${XDG_STATE_HOME:-$HOME/.local/state}/bluesky-automod`. Set `BSKY_AUTOMOD_STATE_DIR` to use another private directory. If the ownership ledger is lost, the tool treats blocks already present in the repo as external.

`likesOf` uses the likes currently visible to the public Bluesky AppView. Cached results may lag, and changes in likes can affect eligibility on the next run. Review the prune preview when using those rules.

## Tests

Run `npm ci` once to install test dependencies, then `npm test`. The suite covers the CLI and dashboards, the AT Protocol OAuth SDK against a simulated provider, and hosted account, grant, and session isolation.

Run `npm run test:properties` for generated cases covering rules, repository pagination, block ownership, compare-and-swap conflicts, interrupted writes, and authorization. The stateful ownership test compares sequences of rule changes, runs, releases, and manual block edits against a reference model. Set `FC_RUNS` to increase the number of cases per property.

A failure reports a seed and shrink path. Use those values with the failing property's test name to replay only that case.

```bash
FC_SEED=123 FC_PATH='0:1' node --test --test-name-pattern 'stateful block histories' testing/reconcile.property.test.mjs
```

## Private dashboard

Start the dashboard on the server that holds the rules and ownership ledger. Supply a separate dashboard password of at least 16 characters, and supply the Bluesky app password if you want to run checks or release blocks from the browser.

```bash
read -rsp 'Dashboard password: ' automod_dashboard_password
printf '\n'
read -rsp 'Bluesky app password: ' automod_password
printf '\n'
BSKY_AUTOMOD_DASHBOARD_PASSWORD="$automod_dashboard_password" \
BSKY_AUTOMOD_APP_PASSWORD="$automod_password" \
./automod serve --config rules.json
unset automod_dashboard_password automod_password
```

The dashboard listens only on IPv4 loopback. On the same machine, open `http://127.0.0.1:8787`. From another machine, forward the port over SSH and open the same address locally.

```bash
ssh -N -L 8787:127.0.0.1:8787 your-server
```

Use the username `automod` and your dashboard password. Choose another server port with `serve --port PORT`. Run the dashboard and any scheduled commands with the same account configuration and state directory.

Rules accept Bluesky handles, account DIDs, Bluesky post links, and AT post URIs. The editor resolves handles and post authors through Bluesky's public API and saves canonical IDs. It looks up public handles for accounts displayed in results and history. **Preview** shows potential new blocks, accounts already blocked, holds, and allowlist exclusions for the rules in the editor.

**Block once** checks current ownership and holds, then creates blocks only for accounts marked as new in the preview. The active rules stay in effect. **Save and activate** replaces the active rules with the current edits in one step. Scheduled runs and **Run active rules now** use those rules. After the active rules change, reload an older editor or generate a new preview before using it.

On upgrade the app imports legacy account JSON once. It preserves any previously archived draft and any unfinished draft that differs from active rules in the private database. Those drafts stay inactive. The original JSON files are left in place for recovery.

Block history records new owned blocks, existing blocks observed by a run, holds, manual decisions, releases, and pruning. New blocks record the run, rule revision, and matching direct account or public post. Pre-dashboard ledger entries still appear in the tracked list. Earlier events and evidence that were never recorded are unavailable. Ownership changes and their history events are committed together in the private database.

**Release** deletes one exact tool-owned record and puts its account on hold. **Undo this run** applies that same ownership check to each block created by the run, releasing and holding eligible accounts. **Keep** leaves the record in Bluesky and gives up tool ownership. **Clear hold** lets rules manage that account again. A release pending after an interrupted request can be retried from the same screen. The pruning preview leaves all records in place.

### CLI commands

| Dashboard operation | CLI |
| --- | --- |
| Load active rules | `./automod rules show` |
| Preview edits | `./automod rules preview edited-rules.json` |
| Block once | `./automod rules once PREVIEW_ID` |
| Save and activate | `./automod rules activate edited-rules.json` |
| View tracked blocks and changes | `./automod history [DID]` |
| Resolve display handles | `./automod profiles DID [DID ...]` |
| Keep a block | `./automod keep DID` |
| Release one tool-owned block | `./automod release DID` |
| Undo a run | `./automod undo RUN_ID` |
| Clear a hold | `./automod resume DID` |
| Run a check now | `./automod apply` |
| Preview pruning | `./automod plan --prune` |
| Pause or unpause scheduled checks | `./automod pause` / `./automod unpause` |

For CLI rule editing, start with `./automod rules show > edited-rules.json` in a private directory and preserve the file's `revision` field so a concurrent change is detected. Preview and activation accept `-` to read JSON from standard input. Pass the `previewId` from the preview result to `rules once`. The same commands work in hosted mode with `./automod remote DID`.

Point an external timer at `./automod --config /path/to/rules.json tick` for scheduled add-only runs. The dashboard pause control applies to `tick`. An explicit `apply` still runs while paused.

## Hosted dashboard for multiple users

Hosted mode serves one invite-only dashboard for multiple Bluesky accounts. It uses AT Protocol OAuth for sign-in and keeps the browser session separate from the authorization used for scheduled work. Users can inspect and edit rules after signing in. **Enable automation** requests only permission to create and delete their individual block records. Signing out ends the browser session. **Disconnect automation** stops scheduled writes and asks Bluesky to revoke the grant.

On Linux with Node.js 22.13 or newer, install the locked production dependencies, then run one hosted process behind an HTTPS reverse proxy.

```bash
npm ci --omit=dev
export BSKY_AUTOMOD_HOST_DIR=/path/to/private/automod-state
./automod host --origin https://automod.example.net --port 8787
```

Set `--origin` to the actual public HTTPS origin. Forward it to `127.0.0.1:8787`, preserving the public `Host` header. The public origin serves the OAuth metadata and signing keys at `/oauth/client.json` and `/oauth/jwks.json`. The provider returns the browser to `/oauth/callback`. Keep OAuth callback query strings out of proxy logs.

Use a separate terminal as the same Linux service user with the same `BSKY_AUTOMOD_HOST_DIR` to invite accounts by DID and run operator commands.

```bash
./automod remote invite did:plc:example
./automod remote did:plc:example connection
./automod remote did:plc:example history
./automod remote did:plc:example rules show
./automod remote did:plc:example plan
```

After an invited account signs in once, its rules, preview, apply, pause, unpause, keep, release, and resume commands are available through that same CLI. Rule drafts use the same format as in single-account mode. The operator socket is local to the service user. The web session determines the account for every dashboard request. The hosted operator explicitly selects an account on the CLI.

The host checks connected, unpaused accounts every 15 minutes by default. Change the interval with `--interval-seconds`. Scheduled checks only add blocks. To suspend a user's access and disconnect their automation, use `./automod remote uninvite DID`. Existing Bluesky blocks and their local history are retained.

Hosted mode uses `host.sqlite3` for all runtime state, including the service signing key, OAuth grants, browser sessions, tokens, active policies, ownership, history, previews, and submission receipts. Use a persistent directory owned by the service user with mode `0700` and treat its backups as credentials. Back up the database with SQLite's backup operation or after stopping the service so the backup includes committed writes in the WAL.

### Submit DIDs from an existing daemon

Sign in to the hosted dashboard and connect block automation. Open **Daemon integration** and choose **Create token**. Give the token to your daemon. It can submit DIDs for your account through one HTTPS endpoint. It has no access to the rules, history, block removal, or token management.

```json
{"requestId":"daemon-job-1842","dids":["did:plc:subject1","did:plc:subject2"]}
```

```bash
printf 'Authorization: Bearer %s\n' "$AUTOMOD_SUBMISSION_TOKEN" |
  curl --fail-with-body --header @- --header 'Content-Type: application/json' \
    --data-binary @candidates.json https://automod.example.net/api/submissions
```

Each submission can create individual blocks immediately. The app deduplicates DIDs, respects the current allowlist and holds, and leaves blocks it finds in place. Pausing automation also pauses submissions. Removing a DID from a later batch has no effect on existing blocks. Rule pruning leaves blocks created through submissions in place. Use **Undo this run** or **Release** to remove tool-owned blocks.

The response contains the `runId` and counts for unique DIDs received, created, already blocked, held, and excluded. An optional `requestId` lets the daemon safely retry after a timeout. Reuse it for the same set of DIDs to resume an interrupted write or retrieve the completed receipt. Use a new request ID for a new set or a new run. Keep the token in the daemon's secrets and rotate or revoke it from the dashboard when needed.

The server operator can manage the same token via `./automod remote DID submission-token status|rotate|revoke`. To submit directly with CLI access, run `./automod remote DID submit candidates.json` in hosted mode or `./automod submit candidates.json` in single-account mode. Both accept `-` for JSON on standard input.
