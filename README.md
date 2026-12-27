# Bluesky personal automod

A Linux command-line tool that evaluates local rules and creates ordinary, individual Bluesky blocks. The rules, reasons and ownership ledger live on your machine. Bluesky publishes the resulting direct blocks as normal public records. A rule using `likesOf` requests the liker list for the specified public post from Bluesky’s public API without signing in.

## Run it

You’ll need Node.js 22 or later, Bash and `flock` from util-linux. The tool uses Node’s standard library and has no package installation step.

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
- State lives under `${XDG_STATE_HOME:-$HOME/.local/state}/bluesky-automod`. Set `BSKY_AUTOMOD_STATE_DIR` to use another private directory. Keep one ledger per account. If it is lost, the tool treats blocks already present in the repo as external.

`likesOf` uses the likes currently visible to the public Bluesky AppView. Cached results may lag, and changes in likes can affect eligibility on the next run. Review the prune preview when using those rules.

Run the ownership and mocked-PDS CLI tests with `node --test`.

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

Rules accept Bluesky handles, account DIDs, Bluesky post links, and AT post URIs. The editor resolves handles and post authors through Bluesky's public API and saves canonical IDs. Preview uses the unsaved draft and makes no writes. Saving a draft changes the rules only. **Run now** applies saved rules and creates missing blocks. An old editor revision is rejected if the file changed. Reload the latest version before applying your edits again.

Block history records new owned blocks, existing blocks observed by a run, holds, manual decisions, releases, and pruning. It includes the rule names known when a block was created or first observed. Pre-dashboard ledger entries still appear in the tracked list. Earlier events and rule names that were never recorded are unavailable. History is private and is kept in the same file as ownership state.

**Release** deletes one exact tool-owned record and puts its account on hold. **Keep** leaves the record in Bluesky and gives up tool ownership. **Clear hold** lets rules manage that account again. A release pending after an interrupted request can be retried from the same screen. The pruning preview leaves all records in place.

### CLI commands

| Dashboard operation | CLI |
| --- | --- |
| Load rules | `./automod rules show` |
| Preview a draft | `./automod rules preview draft.json` |
| Save a draft | `./automod rules save draft.json` |
| View tracked blocks and changes | `./automod history [DID]` |
| Keep a block | `./automod keep DID` |
| Release one tool-owned block | `./automod release DID` |
| Clear a hold | `./automod resume DID` |
| Run a check now | `./automod apply` |
| Preview pruning | `./automod plan --prune` |
| Pause or unpause scheduled checks | `./automod pause` / `./automod unpause` |

For CLI rule editing, start with `./automod rules show > draft.json` in a private directory and preserve the draft's `revision` field. Both rule write commands also accept `-` to read JSON from standard input.

Point an external timer at `./automod --config /path/to/rules.json tick` for scheduled add-only runs. The dashboard pause control applies to `tick`. An explicit `apply` still runs while paused.
