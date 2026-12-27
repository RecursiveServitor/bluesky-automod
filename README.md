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
