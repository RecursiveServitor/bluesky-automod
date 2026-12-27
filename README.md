# Bluesky automod

Automate individual Bluesky blocks from your own rules or from a batch of account DIDs supplied by another tool. Use the dashboard to preview matches, apply a batch once, or activate rules for recurring checks. The CLI exposes the same rule and block operations.

**Bluesky publishes the individual block records.** Your rules, matched posts, ownership history, and daemon receipts stay in automod's private state.

- Sign in with Bluesky or run an invite-only instance. [Hosted dashboard](#hosted-dashboard)
- Run the CLI for one account or open a dashboard over SSH. [Standalone mode](#standalone-mode)
- Keep your own automation and send automod the DIDs to block. [Daemon integration](#daemon-integration)

## Hosted dashboard

1. Ask the operator to invite your Bluesky account, then open the dashboard and sign in with Bluesky.
2. Add rules under **Rules**. Use **Preview** to see proposed blocks, existing blocks, holds, and allowlist exclusions.
3. Choose **Block once** to apply the new blocks from that preview, or **Save and activate** to make the editor contents the active rules. Saving takes effect for future checks. **Run active rules now** starts an immediate check.

You can edit and preview after signing in. **Enable automation** grants permission to create and delete only your individual block records. Signing out ends the browser session. **Disconnect automation** stops scheduled writes and asks Bluesky to revoke the grant.

Rules match explicit accounts or people who liked a specified public post. The editor and CLI rule import accept handles, DIDs, Bluesky post links, and AT post URIs. The allowlist takes priority. Automod reads likes from the public Bluesky AppView without signing in. Cached results can lag.

### Run a hosted instance

You’ll need Linux, Node.js 22.13 or later, Bash, and `flock` from util-linux. Run the app as a service user with a persistent state directory owned by that user with mode `0700`.

```bash
npm ci --omit=dev
export BSKY_AUTOMOD_HOST_DIR=/path/to/private/automod-state
./automod host --origin https://automod.example.net --port 8787
```

Set `--origin` to the public HTTPS address. Forward HTTPS traffic to the loopback listener at `127.0.0.1:8787`, preserving the public `Host` header and the `Authorization` header if you use daemon submissions. OAuth uses `/oauth/client.json`, `/oauth/jwks.json`, and `/oauth/callback` at that origin. Keep OAuth callback query strings out of proxy logs.

In another terminal, with the same service user and `BSKY_AUTOMOD_HOST_DIR`, invite accounts by DID and run commands over the local operator socket.

```bash
./automod remote invite did:plc:example
./automod remote did:plc:example connection
./automod remote did:plc:example rules show
```

The account must sign in once before you can manage its rules and history. The host checks connected, unpaused accounts every 15 minutes by default. Change the interval with `--interval-seconds`. Use `./automod remote uninvite DID` to withdraw access and disconnect automation. Existing blocks and history are retained.

## Standalone mode

Use the same runtime requirements as hosted mode. The standalone CLI uses Node's built-in SQLite and has no package installation step.

1. Copy the sample configuration with `install -m 600 rules.example.json rules.json`.
2. Fill in your account DID, handle, and HTTPS PDS origin. The `#atproto_pds` service entry in your DID document gives the PDS origin. [Sample configuration](rules.example.json)
3. Add target DIDs to `subjects`, canonical post URIs such as `at://did:plc:AUTHOR/app.bsky.feed.post/RECORD_KEY` to `likesOf`, and exempt DIDs to `allow`.

```bash
./automod plan
read -rsp 'Bluesky app password: ' automod_password
printf '\n'
BSKY_AUTOMOD_APP_PASSWORD="$automod_password" ./automod apply
unset automod_password
```

`plan` previews the active rules and needs no password. `apply` evaluates those rules again and uses the app password for writes. To apply only the candidates from a specific preview, use `rules preview` followed by `rules once`. After you activate a policy through the dashboard or CLI, SQLite holds the active rules and allowlist. The configuration file still provides the account and PDS.

For scheduled add-only checks, run `./automod --config /path/to/rules.json tick` from an external timer. Use the same state directory for scheduled and manual commands.

### Open the local dashboard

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

The dashboard password must be at least 16 characters. The Bluesky app password is required for block writes. Open `http://127.0.0.1:8787` and sign in as `automod` with the dashboard password. The dashboard listens on IPv4 loopback. To open a dashboard running on another machine, forward the port over SSH.

```bash
ssh -N -L 8787:127.0.0.1:8787 your-server
```

## Block ownership and recovery

Scheduled checks add missing blocks. Removing a rule or adding someone to the allowlist stops future rule-based blocks. Existing blocks stay in place until you release them or request pruning.

| Action | Effect |
| --- | --- |
| **Release** | Removes one exact block owned by automod and puts the account on hold. |
| **Undo this run** | Releases the blocks from a run that automod still owns and puts those accounts on hold. |
| **Keep** | Leaves the block in Bluesky and gives up automod ownership. |
| **Clear hold** | Lets automod manage the account again. |
| **Preview pruning** | Shows which rule-created blocks no longer match. Use `apply --prune` to carry out that removal. |

Automod leaves existing manual blocks under your control. If you remove a block that automod is managing, it puts the account on hold. Block history records the rule or daemon submission behind owned blocks, along with releases, pruning, and holds.

Before writing to Bluesky, automod records its intent. If a response is lost, it checks the exact record before claiming ownership or retrying. It checks both the repository revision and the owned record's content ID before removing a block.

### Resume an interrupted Block once

Open **Block history → Interrupted batches** and expand the run to review the accounts left to check. **Resume batch** rechecks those accounts against current blocks and holds. It never adds later likes or repeats a confirmed block, even if you have since released it. A block whose response was lost may still appear here until automod verifies it with Bluesky.

**Discard remaining** ends the batch and leaves existing blocks alone. **Undo this run** also releases the blocks still owned by that run across all attempts. Changing the active rules invalidates unfinished previews. A scheduled check never resumes a batch for you.

From the CLI, find the `previewId` in `./automod history` under `interruptedBatches`. Run `./automod rules once PREVIEW_ID` again to resume, or `./automod rules discard PREVIEW_ID` to stop.

## CLI reference

In standalone mode the examples use the default `rules.json`. To select another configuration, put `--config FILE` before the command. In hosted mode, replace `./automod` with `./automod remote DID`.

| Operation | Command |
| --- | --- |
| Export active rules | `./automod rules show` |
| Preview a rules file | `./automod rules preview edited-rules.json` |
| Block once or resume an interrupted batch | `./automod rules once PREVIEW_ID` |
| Discard an unfinished preview | `./automod rules discard PREVIEW_ID` |
| Save and activate | `./automod rules activate edited-rules.json` |
| Preview active rules | `./automod plan` |
| Run active rules now | `./automod apply` |
| Preview or apply pruning | `./automod plan --prune` or `./automod apply --prune` |
| View history | `./automod history [DID]` |
| Keep, release, or clear a hold | `./automod keep DID`, `./automod release DID`, or `./automod resume DID` |
| Undo a run | `./automod undo RUN_ID` |
| Pause or resume automatic writes | `./automod pause` or `./automod unpause` |
| Resolve display handles | `./automod profiles DID [DID ...]` |

Start an edit with `./automod rules show > edited-rules.json` and keep the exported `revision` to detect competing changes. Preview and activation accept `-` for JSON on standard input. Pass the `previewId` from a preview with new blocks to `rules once`. If active rules change, generate a fresh preview.

Pause applies to scheduled checks and new daemon submissions. Explicit actions such as `apply` and `rules once` remain available.

## Daemon integration

Your daemon can use its existing rules and send the resulting DIDs to automod for blocking, auditing, and undo. In hosted mode, enable automation, then use **Daemon integration → Create token**. Store the token in the daemon's secrets. It authorizes block submissions for that account.

Save a payload as `candidates.json`, replacing the example DIDs with the accounts to block.

```json
{
  "requestId": "daemon-job-1842",
  "dids": ["did:plc:subject1", "did:plc:subject2"]
}
```

```bash
printf 'Authorization: Bearer %s\n' "$AUTOMOD_SUBMISSION_TOKEN" |
  curl --fail-with-body --header @- --header 'Content-Type: application/json' \
    --data-binary @candidates.json https://automod.example.net/api/submissions
```

The response includes the `runId` and counts of unique DIDs received, blocks created, existing blocks, holds, and exclusions. Reuse an optional `requestId` with the same set of DIDs to retry after an interruption or retrieve the completed receipt. A new batch needs a new request ID if you use one.

Submissions respect the allowlist and holds. Each batch adds eligible blocks. Later batches and rule pruning leave submission-owned blocks in place. Use **Release** or **Undo this run** to remove them.

For CLI submissions, use `./automod submit candidates.json` or `./automod remote DID submit candidates.json`. Both accept JSON on standard input with `-`. Manage the hosted token from the dashboard or with `./automod remote DID submission-token status|rotate|revoke`.

## State and backups

| Mode | SQLite database |
| --- | --- |
| Hosted | `host.sqlite3` in `BSKY_AUTOMOD_HOST_DIR`, which defaults to the standalone state directory's `hosted` subdirectory |
| Standalone | `state.sqlite3` in `BSKY_AUTOMOD_STATE_DIR`, which defaults to `${XDG_STATE_HOME:-$HOME/.local/state}/bluesky-automod` |

SQLite stores active rules, ownership, history, holds, previews, and submission receipts. Hosted mode also stores OAuth credentials, sessions, invitations, signing keys, and hashed submission tokens. Keep the state directory and backups private. Use SQLite's backup operation for a running instance. For an offline copy, stop the app and copy the database along with its write-ahead log if one remains.

An upgrade imports legacy per-account JSON once, leaves the original files in place for recovery, and preserves differing old drafts in the database as inactive data.

## Tests

```bash
npm ci
npm test
npm run test:properties
```

The suite exercises the CLI, dashboards, simulated OAuth and PDS workflows, account isolation, and SQLite migrations. Property tests cover rules, ownership, pagination, and recovery after partial writes. Set `FC_RUNS` to increase generated cases. Use the reported seed and shrink path to replay a failure.

```bash
FC_SEED=123 FC_PATH='0:1' node --test --test-name-pattern 'stateful block histories' testing/reconcile.property.test.mjs
```
