# Bluesky automod

Bluesky automod lets you mute or block a group of accounts without publishing a list. You can also hide someone’s reposts or quote posts while keeping their original posts in your feed.

Enter a few usernames, paste a post link to find people who liked it, or [import a Bluesky moderation list](#import-from-bluesky). Preview who would be affected, then apply the changes once or let Automod check for new matches automatically.

**Mutes are private. Individual blocks are public on Bluesky.** People watching public repository updates can see which blocks were added or removed together. Automod keeps your rules, [private lists](#private-lists) and moderation history on the computer running the dashboard. Choose a host you trust.

[Use the dashboard](#hosted-dashboard) · [Browser extension](#browser-extension) · [Host your own](#run-a-hosted-instance) · [Run locally](#standalone-mode) · [CLI](#cli-reference) · [Daemon integration](#daemon-integration)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/rules-dark.png">
  <img src="docs/screenshots/rules.png" alt="Four rules in the dashboard mute book club reposts, mute accounts to avoid spoilers, hide match day quote posts, and block repeat spammers.">
</picture>

## Hosted dashboard

Ask the person running the dashboard to invite your Bluesky account and send you the link. Open it and choose **Sign in with Bluesky**. You can also [run your own dashboard](#run-a-hosted-instance).

### Try your first rule

A rule tells Automod which accounts to look for and what to do when it finds them. Say you enjoy your book club’s reviews, but you’d like to hide the members’ reposts.

1. Go to **Settings → Enable muting** and approve the permissions on Bluesky.
2. On the **Rules** tab, choose **Add rule**. Name it *Book club reposts* and set **Action** to **Mute reposts (private)**.
3. Enter the members’ Bluesky handles under **Accounts**, one per line. To make an exception across all rules, add that person’s handle to the **Allowlist**.
4. Choose **Preview this rule**. You can review the results without changing anything on Bluesky.

In this example, the rule matches three accounts. Automod skips `@bookmark.example` because it’s on the allowlist.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/preview-dark.png">
  <img src="docs/screenshots/preview.png" alt="The preview proposes muting reposts from @ink.example and @pen.example. It marks @bookmark.example as excluded and offers a Mute once button for two accounts.">
</picture>

- **Mute once** applies the changes in this preview without saving a new rule. The mutes don’t expire.
- **Save and activate** saves all your rules for regular checks. Use **Preview** at the bottom of the page to review everything first, including other rules and list members.

Open **Moderation history** to see which rule matched each account and [restore a previous mute](#mute-ownership-and-recovery) or [undo a block](#block-ownership-and-recovery).

### Previews and saved rules

The one-time button reads **Block once** for blocks or **Apply once** for a mix of blocks and mutes. The full preview counts public blocks, private mutes, holds and exclusions separately. It includes manual list members, imports and daemon submissions.

On the hosted dashboard, **Run saved rules** starts a background check. You can close the tab or reload it. **Stop run** cancels active lookups. If a group of writes is already in flight, it finishes that group (up to 200 block changes or four mute changes) and stops before the next one. It leaves the schedule on if it was already on. To stop the run and suspend scheduled work, choose **Pause**. The status bar shows how many posts and likes have been checked, then counts confirmed changes against the planned total. Expand **Run details** to see how many accounts matched, how many requests Automod made, and where the time went. Already blocked, held and excluded accounts do not count as new blocks. Read-only operations such as browsing history and inspecting lists remain available. Concurrent writes, including saving a preview, still require exclusive access to the account.

**Enable automation** requests only block creation and deletion. Existing grants keep working. To use mutes, select **Settings → Enable muting** and approve the additional Bluesky permissions to read viewer settings and mute or unmute accounts. This grant also supports blocks. Check it with `./automod remote DID connection` (`muteAuthorized: true`). The interactive grant stays in the browser. Signing out ends the browser session. **Disconnect automation** stops scheduled writes and asks Bluesky to revoke the grant.

Select the **Rules**, **Private lists** or **Allowlist** heading to fold that section. The dashboard remembers these three choices for this account in this browser. Validation can open a section temporarily. **Go to top** returns to the dashboard header without changing any folds. Folding preserves edits and filters on the page. Preview and save include all three sections, even when folded. Reloading discards unsaved edits.

Saved rules start collapsed. Select a rule heading to edit it, or use **Expand all** and **Collapse all** for multiple rules. Collapsing a rule leaves it included in previews and saves.

Search the editor by rule name, list, account or post key. Pasting a Bluesky post link searches by its post key. Select a private list to narrow the results. These filters only change what you see. The footer shows **Preview all … rules** while filtered. **Save and activate** always covers the entire editor, including hidden rules. A disabled list is marked beside each affected rule.

**Preview this rule** uses the rule's own subjects and posts, its list default, the list's enabled state, and the editor's allowlist. It ignores other sources even if they match the same DID. A one-time batch from that preview is limited to its proposed changes. An unapproved preview expires after 24 hours. An approved batch stays available for recovery until completed or discarded. A later check of saved rules will still use all enabled sources. To see which rule wins when actions overlap, use the full preview.

For a single-rule preview from the CLI, run `./automod rules preview edited-rules.json 'rule=Quiet feed'`. The name must identify exactly one rule. Pass the returned `previewId` to `./automod rules once PREVIEW_ID` to apply those changes once. The same selector works with `./automod remote DID rules preview FILE 'rule=Quiet feed'`.

### Follow likes or save a snapshot

Use **From post** to start a rule from a Bluesky post link.

- **Mirror** keeps the post links in the rule. Scheduled checks include new likers.
- **Snapshot current likers** replaces the rule’s post links with the accounts found now. Existing accounts already entered in the rule stay in it. Review the edited rule, then choose **Save and activate**. You can edit the accounts later.
- **Block once** or **Mute once** applies a preview once without saving a rule.

Snapshot and Mirror both respect the allowlist when applying actions. Removing a like does not automatically undo an earlier action.

To convert one rule in a file, run `./automod rules snapshot edited-rules.json 'rule=Quiet feed' > fixed.json`. This writes the whole updated policy to the new file. Review it with `./automod rules preview fixed.json`, then activate with `./automod rules activate fixed.json`.

Large previews show 25 accounts per page. One-time actions apply to all proposed changes across the preview. If you enable automation while editing, return in the same tab to recover the unsaved fields. If the saved rules changed during authorization, the dashboard shows the earlier edits separately for comparison.

Rules match explicit accounts or people who liked a specified public post. The editor and CLI rule import accept handles, DIDs, Bluesky post links, and AT post URIs. The allowlist takes priority. Automod reads likes from the public Bluesky AppView without signing in. Cached results can lag.

## Moderation actions

Choose an action on a rule, a private list, an import or a daemon submission. Use the same values in JSON and the CLI.

| Action | `action` value | What changes on Bluesky |
| --- | --- | --- |
| Block | `block` | Creates a public individual block. This remains the default. |
| Mute | `mute` | Privately mutes the account. |
| Mute reposts | `mute-reposts` | Privately hides posts this account reposts. |
| Mute quote posts | `mute-quotes` | Privately hides this account's quote posts. |

An explicit rule action overrides its private list's default. Without a list, an unspecified action means Block. Included lists keep their source actions. The allowlist and your own account are always excluded. When several active rules match one DID, Block wins, then Mute. Matching both partial mutes hides reposts and quote posts while keeping original posts visible.

**Changing a rule does not remove existing blocks.** If you want to switch an already blocked account to a mute, save the mute rule, release the managed block in **Moderation history**, then run the rules. A block hold and a mute hold are independent. Changing a list default affects future checks. The action on a previously approved batch cannot silently change.

## Run a hosted instance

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
./automod remote did:plc:example progress
```

Use `./automod remote DID apply --background` to start the same check and get its run ID. The authenticated dashboard endpoints are `POST /api/apply/start` (202 after the run is recorded) and `GET /api/progress`. The latter returns the same status as `remote DID progress`. Check `lastRun.id`, `lastRun.status` and, once planning finishes, `lastRun.progress` for the total, created and removed counts. Regular `apply` still waits for the full result.

The hosted dashboard subscribes to `GET /api/events` using server-sent events. The signed-in browser session selects the account. Each connection starts with the current progress snapshot, so a tab that reconnects after a run finishes immediately sees the outcome. Run boundaries are sent immediately. Rapid writes are combined into at most one progress update every 250 ms. A `refresh` flag tells the dashboard when to refresh detailed history. Hidden tabs close their streams and reconnect when visible.

The hosted dashboard checks the current repository commit on every block inventory read. If the account, PDS and commit still match, it can reuse the public block records in memory. The cache holds up to 16 accounts and 32 MiB of serialized data. Disconnecting automation or revoking an invitation clears that account’s entry. Private mutes and post likes are read separately.

Configure the reverse proxy to stream `text/event-stream` responses without buffering and allow idle intervals longer than the 15-second heartbeat. The server rechecks the session before each update and heartbeat. The CLI and other clients can continue requesting individual snapshots.

The account must sign in once before you can manage its rules and history. The host checks connected, unpaused accounts every 15 minutes by default. It runs up to four scheduled checks and up to four batch recoveries concurrently, including overlapping timer passes. Each account keeps one writer. **Pause** lets an in-flight group finish and stops further scheduled writes for that account. Change the interval with `--interval-seconds`. Use `./automod remote uninvite DID` to withdraw access and disconnect automation. Existing blocks and history are retained.

### Sessions and devices

**Settings → Sessions and devices** shows each browser's sign-in time, last request and expiry, alongside paired extensions and pending codes. The current session is marked. Older sessions show a generic browser name until the next sign-in. A session expires seven days after sign-in. Revoke one entry to end its access, including open progress streams. **Sign out everywhere** also cancels pending sign-ins and pairing codes. This leaves scheduled work, the Bluesky automation grant and daemon tokens active.

```bash
./automod remote DID sessions list
./automod remote DID sessions revoke ID
./automod remote DID sessions revoke-all
```

## Browser extension

The hosted dashboard builds a Firefox or Chromium extension for its own HTTPS origin, including self-hosted instances. In **Settings → Browser extension**, download the ZIP for your browser.

1. In Firefox desktop 140 or later, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select the Firefox ZIP. This unsigned development build needs to be loaded again after a restart.
2. For Chromium, extract the Chromium ZIP, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the folder containing `manifest.json`. Keep that folder in place.
3. In the dashboard, give the browser a name and choose **Read only** or **Read and moderate**. Create a pairing code and paste it into the toolbar popup within ten minutes. Each code works once.
4. Optionally open **Extension settings** in the toolbar popup, select **Show Automod controls on bsky.app** and grant site access. Turn it off there to remove the controls and revoke site access. The toolbar still works without this permission.

Choose **Add likers to list** from the shield next to a post’s menu or from the toolbar popup on the post. Both preview the matches and open the same private list picker. Choose a list to inherit its default action. Changing that action explicitly overrides the default. Check whether the preview shows a public block or a private mute. Choose **Snapshot** for just the previewed likers or **Mirror** for current and future likers. Saving creates a named rule in the list. Use **Preview likers** to review candidates for a one-time block or mute. **Manage author** opens the post author’s moderation controls. A moderation-list shield shows coverage or opens the dashboard to review a Snapshot or Mirror.

Actions use the account paired with the extension, even if you switch accounts on Bluesky. Check the account shown in the extension before confirming. The controls work on the Bluesky website. If the site layout changes or a post has no identifiable link, open it and use the toolbar popup.

| Open the popup on | Available actions |
| --- | --- |
| Profile | View recorded ownership, matching reasons and recent changes. With moderation access, block or mute an account, release or keep an owned block or mute, clear a hold, allowlist the account or add it to a private list. |
| Post | With moderation access, preview the current likers, page through proposed actions, queue the preview once or save a snapshot or mirror rule with an optional private list. |
| Moderation list | Verify coverage or open the dashboard with the selected action and Snapshot or Mirror preselected. Review the membership and exceptions there before importing. |
| Other pages | View automation status, pending batches and recent errors. Moderators can pause and resume automation. |

Profile status comes from private history. An untracked profile may already have a manual block. Automod checks the repository before writing. Blocking requires the account's existing Bluesky automation grant. Saving an allowlist entry, a private list member or a recurring rule has the same effect as **Save and activate** in the dashboard. Approved batches continue with any newly excluded matches removed.

The toolbar reads the current tab on demand. With site access enabled, a content script adds the buttons locally. Scrolling sends nothing to the dashboard. Choosing a profile, author or list sends its identifier to the paired server. A post identifier is sent when you request a preview. Query strings and fragments are discarded. The background script opens an extension window or tab for private details, pairing and confirmations. These stay outside the Bluesky page. Dashboard links use your regular sign-in. Version 1.5 restricts local storage to trusted extension contexts where supported. On other browsers it migrates the device token into the extension origin's IndexedDB. Reload the updated package to apply this to an existing installation. Signing out of a single dashboard session keeps paired extensions connected. Unpair in the popup or revoke the device in the dashboard, especially before removing the extension. Revocation stops future requests. It leaves existing blocks, saved rules and queued work intact.

The operator can manage the same pairings from the CLI.

```bash
./automod remote DID extension pair read "Home Firefox"
./automod remote DID extension pair manage "Work Chromium"
./automod remote DID extension list
./automod remote DID extension revoke DEVICE_ID
```

For automation, exchange a single-use code by sending JSON `{"code":"CODE"}` to `POST /api/extension/redeem`. Send the returned token as `Authorization: Bearer TOKEN` with JSON requests to `POST /api/extension/command`. Use `{"action":"status"}` to verify the account and scope. The server stores hashes of both secrets. Device access is independent of dashboard cookies, daemon tokens and OAuth grants.

Profile commands use the four action values directly, for example `{"action":"mute-reposts","actor":"did:plc:example"}`. Commands such as `preview`, `watch`, `add` and `queue` use `moderation` for the chosen action because `action` names the command. Send the reviewed action with the queue request. A mismatch is rejected. For `watch`, send `inherit: true` and the reviewed `moderation` to follow the list default. A changed default requires a fresh preview. Supply the returned `snapshotId` to save a fixed membership from the same device, post and preview. Omit it to keep following the post.

Build both packages offline with `node extension/build.mjs https://automod.example`, substituting your own HTTPS origin. The output goes to `dist/`. The server generates the same archives on demand.

When a liked post is unavailable, rule checks report the failed source. They apply additions whose action stays the same regardless of who liked that post. Checks defer all pruning until each source can be read. One-time previews still require complete source data. **Check membership** and **Inspect saved members** show partial results and identify unavailable rules. Releases that depend on the missing data wait for a fresh inspection. A failed mirror refresh keeps its last complete membership and appears in the run summary. The summary also reports skipped mutes and their reasons.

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

`plan` previews the active rules. Block-only previews use public records and need no password. Previewing mutes reads private settings and requires `BSKY_AUTOMOD_APP_PASSWORD`. `apply` evaluates the rules again and uses the app password for writes. To apply only the candidates from a specific preview, use `rules preview` followed by `rules once`. After you activate a policy through the dashboard or CLI, SQLite holds the active rules and allowlist. The configuration file still provides the account and PDS.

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

The dashboard password must be at least 16 characters. The Bluesky app password is required for block writes and for reading or changing private mutes. Open `http://127.0.0.1:8787` and sign in as `automod` with the dashboard password. The dashboard listens on IPv4 loopback. To open a dashboard running on another machine, forward the port over SSH.

```bash
ssh -N -L 8787:127.0.0.1:8787 your-server
```

## Private lists

1. In **Rules**, enter a name under **Private lists** and select **Add list**. Add individual accounts or include other lists. Each rule has a **Private list** selector. Unlisted rules continue to work independently.
2. Select **Preview** to check matches. **Save and activate** saves lists, rule assignments and the allowlist together. To stop a list contributing to automation, clear **Enable automation** and save. This also stops it feeding parent lists and accepting new submissions.
3. Open a list and choose **Inspect saved members** for the current matches, including disabled sources. In **Moderation history**, **Check membership** shows current sources alongside the original reason for a tracked block.

Choose **Rename list** on a saved list to change the name immediately. This preserves rules, included lists, imports, exceptions, daemon credentials and queued work. Historical events keep the name used when the action happened. Use the new name for subsequent CLI commands.

The dashboard checks saved membership again before removing a daemon or snapshot member, skipping someone or releasing actions. If the list changed, reopen **Inspect saved members**. In the CLI, pass the `membershipRevision` from `lists inspect` as the optional final argument to `lists remove`, `imports remove` or `imports skip` for the same check. Use the separate `revision` for `lists release`.

Several lists can share a block or mute. Saved membership displays 25 accounts per page. The release count and confirmation cover the entire list. **Release exclusive actions** checks block and mute ownership separately. It releases actions owned by the selected list, preserves settings required by other sources, and puts the released action on hold. A mute can narrow while another source keeps part of it. An individual **Unblock and hold** or **Restore previous mute** overrides all lists. Removing a list and saving removes its assigned rules, imported members, exceptions, daemon memberships and token. Existing blocks remain until you release or prune them.

For the CLI, start with `./automod rules show > edited-rules.json`. Keep the exported revision and edit the policy. For example, this list combines a manual member and a rule.

```json
{
  "allow": [],
  "lists": [
    { "name": "Example List", "action": "mute-reposts", "enabled": true, "subjects": ["did:plc:example"], "includes": [] }
  ],
  "rules": [
    { "name": "Post likes", "list": "Example List", "action": "mute-quotes", "likesOf": ["at://did:plc:author/app.bsky.feed.post/3jzfcijpj2z2a"] }
  ]
}
```

Replace the example identifiers and run `./automod rules preview edited-rules.json`, then `./automod rules activate edited-rules.json`. Names identify lists. Use `includes` for other list names. Cycles are rejected. Omitting `lists` preserves saved definitions. Omit `allow` to keep the saved allowlist, or use `"allow": []` to clear it. Use `"lists": []` to remove all lists and remove their rule assignments.

## Import from Bluesky

Open **Import → Find my lists**. Select individual moderation lists or **Select all**. You can also paste Bluesky list links or AT URIs, one per line, including lists owned by someone else.

**Preview import** shows each account once, with its source lists and expected outcome. Search by handle or DID, or filter by proposed actions, already covered accounts, holds, exclusions or overlap. Pages use the same frozen preview. Automod checks current blocks and holds again when you commit.

**Skip** leaves an account out of the selected imports. The selection follows you between pages and filters. Check **Skipped accounts** or choose **Include** to change your mind before importing. A skip applies to every new mirror in that import, even if the person joins another one later. Snapshots keep skips for people in the copied list. Existing imports, unrelated rules, manual members and daemon submissions still work independently. Use the account-wide allowlist if you want to exclude someone from all automation.

After import, use **Rules → Inspect saved members → Skip for this import** to skip one source. Use **Import → Skipped accounts → Restore** to remove a saved exception from one list. Skipping leaves existing blocks in place. Restored members become eligible on the next active check.

| Mode | Membership after import |
| --- | --- |
| **Snapshot** | Copies the previewed DIDs once. Later edits to the public list have no effect. Use **Inspect saved members** to remove individual imported memberships. |
| **Mirror** | Starts with the same copy. Scheduled checks refresh enabled mirrors. The public list owner can add accounts to your future runs. **Disconnect mirror** freezes the last complete copy as a snapshot. |

Keep **Enable automation and queue missing actions** checked to begin applying the chosen action through the background worker. Clear it to save disabled lists for later. The host needs a connected automation grant and respects pause. Standalone users can run `./automod recover` to process the initial queue and schedule `./automod tick` for ongoing checks.

**Verify all** checks the saved imported memberships against your individual blocks and, for mute lists, the requested private mute scope. Expand a coverage result to page through missing, held and excluded accounts. A public list subscription alone does not count. Review missing, held and excluded accounts before retiring any public lists. Verification uses the last saved membership, so sync a mirror first if its source recently changed. Automod never edits, deletes or unsubscribes from the originals. Existing subscribers still depend on those public lists.

### CLI migration

Replace `./automod` with `./automod remote DID` for a hosted account.

```bash
./automod imports discover
./automod imports preview all
./automod imports inspect PREVIEW_ID create
./automod imports snapshot PREVIEW_ID except did:plc:example
./automod recover
./automod imports verify
```

To mute instead, put the action before the source, e.g. `./automod imports preview mute-quotes all`. Use the returned `previewId` to import the reviewed membership and action. Both `snapshot` and `mirror` also accept the action before a URL when importing directly. Replace the example DID with one or more DIDs from the preview or omit `except` and its arguments to keep everyone. Each account keeps one import preview. A newer preview replaces it. A saved policy change requires a fresh preview. You can also supply `all` or one or more list links directly to `snapshot` or `mirror` for unattended imports.

| Operation | Command |
| --- | --- |
| Preview selected sources | `./automod imports preview URL [URL ...]` |
| Inspect 25 accounts at a time | `./automod imports inspect PREVIEW_ID [FILTER] [PAGE]` |
| Skip accounts when importing | `./automod imports mirror PREVIEW_ID except DID [DID ...]` |
| Skip a member of one saved import | `./automod imports skip LIST DID` |
| List saved exceptions | `./automod imports exceptions LIST [PAGE]` |
| Restore an account to one source | `./automod imports restore LIST DID` |
| Save disabled snapshots | `./automod imports snapshot disabled PREVIEW_ID` |
| Mirror selected lists | `./automod imports mirror URL [URL ...]` |
| View sources, counts, last copy times and errors | `./automod imports` |
| Refresh memberships without writing blocks | `./automod imports sync [LIST]` |
| Check block and mute coverage | `./automod imports verify [LIST]` |
| Freeze a mirror | `./automod imports disconnect "Example List"` |
| Remove a snapshot membership | `./automod imports remove "Example List" DID` |

Use `all`, `create`, `blocked`, `held`, `excluded`, `overlap`, a handle or a DID as the inspection filter. Page numbers start at 1. Both `snapshot` and `mirror` accept `except` after a preview ID, including with `disabled`.

Sources are identified by their creator DID and record key. Repeated imports skip known sources. Name collisions receive a numeric suffix. Imported members are stored separately from manual members, rules and daemon submissions. Removing a member from a mirror or snapshot never unblocks them automatically. Explicit pruning considers every active source.

Automod reads your own moderation lists from your repository. For other creators it uses Bluesky's public AppView, which can lag behind repository changes. A failed or incomplete refresh retains the last complete copy and reports an error on the Import tab. Each mirror refreshes independently. Removing a private list and saving also removes its import and stops synchronization.

## Mute ownership and recovery

Open **Moderation history** to see the accounts Automod muted and why. In the book club example, select **Restore previous mute** next to either account to see its reposts again. Automod puts that mute on hold so the next check won’t reapply it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/history-dark.png">
  <img src="docs/screenshots/history.png" alt="Moderation history shows two accounts managed by the Book club reposts rule. Each has controls to keep the mute manually or restore its previous setting.">
</picture>

Automod checks private viewer settings before writing. A sufficient manual mute remains yours. When extending a narrower manual mute, automod saves the original scope so **Restore previous mute** can restore it. **Keep mute manually** gives up ownership and leaves the setting in place. **Clear mute hold** lets future checks manage the account again. Undo restores an earlier managed scope when the run extended it. Pruning can narrow a managed mute to the remaining matches plus its manual baseline.

Bluesky replaces the mute setting for an account and provides no per-write record ID. Automod checks again immediately before changing it. An observed outside edit or uncertain write puts the mute on hold for review. A mute hidden by a Bluesky list is skipped. Identical manual re-mutes and changes in the interval between the last read and write cannot be distinguished reliably.

## Block ownership and recovery

Scheduled checks add missing blocks. Removing a rule or adding someone to the allowlist stops future rule-based blocks. Existing blocks stay in place until you release them or request pruning.

| Action | Effect |
| --- | --- |
| **Unblock and hold** | Removes one exact block owned by automod and puts the account on hold. |
| **Undo entire run** | Cancels pending work and releases surviving owned blocks, preserving those shared with other active lists. |
| **Keep manually** | Leaves the block in Bluesky and gives up automod ownership. |
| **Clear hold** | Lets automod manage the account again. |
| **Review additions and removals** | Shows new blocks and mutes, removals and narrower mutes. **Apply reviewed changes** rechecks the plan across all pages. A changed plan requires another review before any write. |

If Undo is interrupted, the original batch stays cancelled. Open **Moderation history → Unfinished undo** and choose **Retry undo**, or repeat `./automod undo RUN_ID`. Automod checks current ownership again and skips actions already released.

Automod leaves existing manual blocks under your control. If you remove a block that automod is managing, it puts the account on hold. Moderation history records the rule or daemon submission behind owned blocks, along with releases, pruning, and holds.

If you release a pending create, automod saves a hold immediately after checking the repository. Recovery will not send another create. If the original request arrives late, the next full check can remove its exact record. A manual replacement stays untouched.

Before writing to Bluesky, automod records its intent. If a response is lost, it checks the exact record before claiming ownership or retrying. It checks both the repository revision and the owned record's content ID before removing a block.

### Find a block

Open **Moderation history** and search for a handle or DID. A handle resolves to its current DID through Bluesky. Use the original DID if the handle has changed hands. **Show all** clears the search. Tracked accounts are sorted by DID and changes are newest first, with 25 rows per page. **Undo entire run** still covers the entire run, including accounts outside the search results.

```bash
./automod history page account=@example.bsky.social
./automod history page tracked=2
./automod history page changes=2 through=150
./automod history page group=runs
./automod history page run=RUN_ID changes=2
./automod history page batch=PREVIEW_ID candidates=2
```

The dashboard groups successful blocks and mutes by run, including retries. Expand a run to browse its accounts in pages of 25. Later releases and manual overrides appear separately. A search limits the displayed counts and details to one account.

Use `group=runs` for the same summaries and `run=RUN_ID` for the underlying writes. When paging through groups, use `changes.through` from the first response as `through` to keep the groups stable while new events arrive.

For stable event paging, pass the first response's `changes.total` as `through` on subsequent requests with the same filter. The `newer` count shows how many events arrived since then. Omit `through` to see the latest changes. Tracked accounts and pending candidates always reflect current state. Use `./automod history` for the complete export.

### Automatic recovery for one-time batches

The host saves the approved batch in SQLite before responding. You can close the browser or sign out. The worker checks for due jobs at startup and every five seconds, independently of scheduled rule checks. Standalone installations run due jobs on each `tick` or `recover` invocation.

Open **Moderation history → Pending batches** to see remaining accounts and retry status. Retries reuse the run ID and frozen candidates, recheck holds, blocks and mute scopes, and skip confirmed creates even after release. Transient errors back off from 30 seconds to one hour, honoring longer server delays. Reconnect automation after an authorization failure. Other rejected requests can require a manual retry.

Scheduled rule checks leave pending accounts to their approved batches. Overlapping batches respect an existing retry deadline for the same account and can still process other candidates. The run status shows `waiting`, the remaining count and the next retry time while those accounts wait. An explicit retry with `rules once` runs immediately.

Pausing stops automatic retries after the current group finishes. **Discard remaining** leaves completed blocks and mutes alone. **Undo batch** cancels the rest and reverses eligible actions across all attempts. The CLI equivalent is `./automod undo RUN_ID`. If Undo loses its connection, scheduled checks keep the cancelled create on hold. Use **Retry undo** in history once the connection returns.

If mute access is missing, reviews show which mute changes are deferred. Block cleanup can proceed separately. Enable muting in Settings and review cleanup again or retry a pending Undo.

**Undo entire run** in history also covers all attempts. Changing rules or lists expires unapproved previews. Queued and interrupted batches keep their original approvals, including after rule renames. Allowlisting an account, removing a matching source or disabling a list can narrow pending work. Skipping an imported member, removing a daemon member or syncing a mirror that dropped a member also withdraws that source’s approval. Batches keep matches backed by another source if the approved action still applies. Restoring a membership cannot add it back to an older approval. Preview alone never queues work.

From the CLI, find the `previewId` in `./automod history page` under `interruptedBatches`. Use `./automod history page batch=PREVIEW_ID` to inspect the remaining candidates. Run `./automod rules once PREVIEW_ID` again to resume, or `./automod rules discard PREVIEW_ID` to stop.

## CLI reference

The command line gives you access to the same rules, actions and history as the dashboard. In standalone mode the examples use the default `rules.json`. To select another configuration, put `--config FILE` before the command. In hosted mode, replace `./automod` with `./automod remote DID`.

| Operation | Command |
| --- | --- |
| Export active rules | `./automod rules show` |
| Preview a rules file or one named rule | `./automod rules preview edited-rules.json [rule=NAME]` |
| Apply once or resume an interrupted batch | `./automod rules once PREVIEW_ID` |
| Queue the approved batch for background execution | `./automod rules queue PREVIEW_ID` |
| Run due jobs without evaluating active rules | `./automod recover` |
| Discard an unfinished preview | `./automod rules discard PREVIEW_ID` |
| Show list definitions and rule assignments | `./automod lists` |
| Inspect membership and preview release | `./automod lists inspect "Example List" [PAGE [snapshot=ID]]` |
| Rename a saved list | `./automod lists rename "Example List" "New name" [REVISION]` |
| Convert post links to a fixed membership | `./automod rules snapshot edited-rules.json rule=NAME` |
| Page through coverage | `./automod imports coverage PAGE [LIST [snapshot=ID]]` |
| Explain an account's current and original sources | `./automod lists why DID` |
| Release exclusive actions, optionally checking the inspection revision | `./automod lists release "Example List" [REVISION]` |
| Remove a daemon membership without releasing a block | `./automod lists remove "Example List" DID` |
| Save and activate | `./automod rules activate edited-rules.json` |
| Preview active rules | `./automod plan` |
| Run active rules now | `./automod apply` |
| Stop a hosted background run | `./automod remote DID stop RUN_ID` |
| Apply a reviewed prune plan | `./automod prune preview` then `./automod prune apply REVISION` |
| Preview or apply pruning | `./automod plan --prune` or `./automod apply --prune` |
| View history | `./automod history [DID]` |
| [Search or page through history](#find-a-block) | `./automod history page [account=HANDLE_OR_DID] [tracked=N] [changes=N] [through=N] [group=runs or run=RUN_ID] [batch=PREVIEW_ID] [candidates=N]` |
| Keep, release, or clear a hold | `./automod keep DID`, `./automod release DID`, or `./automod resume DID` |
| Keep, release or clear a mute hold | `./automod keep-mute DID`, `./automod release-mute DID` or `./automod resume-mute DID` |
| Undo a run | `./automod undo RUN_ID` |
| Pause or resume automatic writes | `./automod pause` or `./automod unpause` |
| Resolve display handles | `./automod profiles DID [DID ...]` |

Start an edit with `./automod rules show > edited-rules.json` and keep the exported `revision` to detect competing changes. Preview and activation accept `-` for JSON on standard input. Pass the `previewId` from a preview with new blocks to `rules once`. If active rules change, generate a fresh preview.

For multipage list inspections and import coverage reports, pass the returned `snapshotId` as `snapshot=ID` on subsequent pages. The dashboard does this automatically. SQLite keeps up to eight inspections per account, valid for five minutes. Omit the ID to refresh. Releasing actions always reads current data.

Pause applies to scheduled checks and new daemon submissions. Explicit actions such as `apply` and `rules once` remain available.

## Daemon integration

Your daemon can use its existing rules and send the resulting DIDs to automod for blocking, muting, auditing and undo. In hosted mode, enable automation, then use **Settings → Daemon integration → Create token**. Store the token in the daemon's secrets. It authorizes submissions for that account and destination. Choose the permitted actions before creating or rotating a token. Existing tokens retain all four actions until you narrow them. Changing the checkboxes takes effect when you rotate. Without an explicit selection the CLI preserves the current permissions on rotation and defaults to all four for a new token.

```bash
./automod remote DID submission-token rotate "Quiet" --actions mute-reposts,mute-quotes
./automod remote DID submission-token status "Quiet"
./automod remote DID submission-token rotate --actions mute
```

The token settings endpoint accepts an optional `actions` array with `action: "rotate"`. An omitted action on a submission still has to resolve to an allowed one. The server rejects disallowed actions with HTTP 403 before planning any writes. A restricted token pins the resolved action to the membership so a later list default change cannot broaden it.

Save a payload as `candidates.json`, replacing the example DIDs with your targets.

```json
{
  "requestId": "daemon-job-1842",
  "action": "mute-quotes",
  "dids": ["did:plc:subject1", "did:plc:subject2"]
}
```

```bash
printf 'Authorization: Bearer %s\n' "$AUTOMOD_SUBMISSION_TOKEN" |
  curl --fail-with-body --header @- --header 'Content-Type: application/json' \
    --data-binary @candidates.json https://automod.example.net/api/submissions
```

The response includes the `runId` and counts of unique DIDs received, blocks created, existing blocks, holds, and exclusions. Mute receipts include `action`, `muted`, `alreadyMuted`, `alreadyBlocked`, `held` and `excluded`. Omit `action` to inherit the named list default or block for unlisted submissions. Explicit actions are saved with named memberships. Reuse an optional `requestId` with the same action and set of DIDs to retry after an interruption or retrieve the completed receipt. A new batch needs a new request ID if you use one.

Submissions respect the allowlist and holds. **Daemon integration → Token destination** selects a saved list or unlisted submissions. Each destination has its own token and request IDs. The server derives the destination from the token. The daemon sends the same payload in either case. Rotating or revoking a token affects only that destination.

Named submissions add persistent membership, including accounts already blocked. Removing that membership or disabling the list can make its blocks eligible for explicit pruning. Unlisted submission-owned blocks and mutes remain protected from rule pruning.

Use `./automod submit candidates.json [LIST]` or `./automod remote DID submit candidates.json [LIST]`. Both accept JSON on standard input with `-`. Manage tokens with `./automod remote DID submission-token status|rotate|revoke [LIST]`. Omit the list for existing unlisted integrations.

## State and backups

| Mode | SQLite database |
| --- | --- |
| Hosted | `host.sqlite3` in `BSKY_AUTOMOD_HOST_DIR`, which defaults to the standalone state directory's `hosted` subdirectory |
| Standalone | `state.sqlite3` in `BSKY_AUTOMOD_STATE_DIR`, which defaults to `${XDG_STATE_HOME:-$HOME/.local/state}/bluesky-automod` |

Automod stores list names and memberships, matched posts, ownership history and daemon receipts locally. Keep state directories private. Hosted OAuth grants, temporary authorization values and client signing keys are encrypted individually with AES-256-GCM. Each record is bound to its namespace and key. Rules, history, account IDs, memberships and other app state remain readable in SQLite. Browser, extension and daemon credentials are stored as hashes.

### State key

Provision a random 32-byte key outside the database directory before starting the host. Point `BSKY_AUTOMOD_KEY_FILE` at that file, or set `LoadCredential=state.key:/etc/bluesky-automod/state.key` on the host service. Direct key files must be regular files owned by the reading user with no group or other permissions. With systemd, keep the originals root-only. The host also accepts root-owned service credentials delivered under `/run/credentials` with a read-only ACL. The service reads only its own credential.

For a simple local setup without an external key the first start creates `credential.key` in the private hosted directory. Protect it separately when copying the database. Move that exact key to the external location before switching to service credentials. Using an unrelated key will stop startup.

**Keep recovery copies of the state and backup keys in a separate secure store.** Losing the state key prevents access to the saved grants and OAuth identity. Losing the backup key prevents restoration. Running the application still requires access to the state key.

### Encrypted backups and recovery

Before upgrading, provision the two independent keys once. As root on a new systemd installation, use a private directory and refuse to overwrite existing files.

```bash
umask 077
install -d -m 700 /etc/bluesky-automod /var/backups/bluesky-automod
( set -C -e
  openssl rand 32 > /etc/bluesky-automod/state.key
  openssl rand 32 > /etc/bluesky-automod/backup.key
)
```

Run the following from the release directory. Use a private temporary filesystem with room for two snapshots. The first upgraded start migrates existing credentials transactionally and compacts SQLite. Test a backup before starting it.

```bash
export BSKY_AUTOMOD_BACKUP_KEY_FILE=/etc/bluesky-automod/backup.key
export TMPDIR=/run
db=/var/lib/bluesky-automod/hosted/host.sqlite3
archive=/var/backups/bluesky-automod/before-upgrade.amdb
./automod backup create "$db" "$archive"
./automod backup verify "$archive"
trial=$(mktemp -d)
./automod backup restore "$archive" "$trial/host.sqlite3"
```

`create` snapshots a running SQLite database including committed WAL data. `archive` encrypts an offline, checkpointed database byte for byte. Both authenticate and decrypt a trial copy, check SQLite integrity and foreign keys, and compare the restored bytes with the snapshot before publishing. `verify` repeats the decryption and SQLite checks. `restore` requires a fresh destination and never replaces an existing file. These commands do not change the live service.

For disaster recovery, stop the host, preserve the current database and sidecars together, and restore into a fresh private directory. The CLI pauses restored accounts before publishing the database. Their saved grants, pending approvals and history remain available for review. Set owner and mode for the service user, provide the matching state key and verify the restored signing identity. Keep the public proxy disabled while you review invitations, revoke stale sessions and rotate affected tokens. Review **Moderation history → Pending batches** and discard approvals that no longer apply. Reconnect outdated grants and use **Resume** or `./automod remote DID unpause` for each account that should resume. Remove temporary plaintext copies when finished.

For daily backups install [the service](hosted/bluesky-automod-backup.service) and [timer](hosted/bluesky-automod-backup.timer) in `/etc/systemd/system`. Adjust the Node executable and release directory to match the deployment. Run `systemctl daemon-reload`, start the service once and confirm it succeeds, then `systemctl enable --now bluesky-automod-backup.timer`. The backup service gets only the independent backup key. `backup daily DATABASE DIRECTORY` removes daily archives older than 30 days only after a new verified snapshot. Keep manual and pre-upgrade archives until the corresponding rollback is no longer needed. Copy encrypted archives off the VM for host-loss recovery.

### Rotating the OAuth signing key

Only the private operator socket can change signing keys. These keys identify the app to Bluesky and are independent of the two encryption keys.

1. Run `./automod remote keys status` and `./automod remote keys prepare`. This publishes the new public key alongside the current one. Repeating prepare returns the same staged key.
2. Check the prepared ID at `/oauth/jwks.json` through the public origin and allow cached copies to refresh. Run `./automod remote keys activate KID` using that ID. New sign-ins now use it.
3. Check status again. Existing grants and pending sign-ins retain their original key. Reconnect remaining accounts through the dashboard when convenient. Once no references remain, run `./automod remote keys retire OLD_KID`. Active keys, unknown bindings, pending exchanges and remaining references prevent premature retirement.

An upgrade imports legacy per-account JSON once, leaves the original files in place for recovery, and preserves differing old drafts in the database as inactive data.

## Performance checks

**Run details** and `./automod remote DID progress` show the current or most recent attempt. The hosted dashboard streams updates and restores the current phase on reconnect. Local users can run `./automod apply --progress` to print live JSON to standard error while keeping command output on standard output. The same flag works with `tick`, `recover`, `rules once`, `prune apply` and `submit`. Use `./automod rules status` for the latest saved result.

- `lastRun.metrics` counts distinct posts checked, like rows read (including duplicates), candidate accounts, block records read, mute profiles read (including rechecks), and cache hits and misses. A failed post counts as checked and stays visible in the run warnings.
- Request counts cover the data reads and moderation writes attempted by Automod. They exclude authentication, host discovery and transport retries. A group of 200 blocks counts as one write request.
- `phaseMs` records elapsed milliseconds per completed phase, including time waiting on Bluesky. A stopped scan retains partial counts. Candidate totals are available once matching finishes.

The hosted inventory cache follows confirmed writes, including partial runs. Every new check still asks the account's data server for the live repository revision. A different host, an outside change or an unconfirmed revision requires a fresh inventory.

Run `node testing/performance.mjs` to time submissions, scheduled checks, previews, history, saved membership and queue discovery against 10,000 synthetic accounts. Pass a different size as the first argument. The benchmark reports the median of seven warm samples. It uses in-memory SQLite, a simulated repository and twelve simulated post reads with 10 ms of latency each. It never contacts Bluesky.

Automod reads up to four independent public posts or handles concurrently per operation. Multiple rules referencing the same post share one lookup per check. Pagination stays sequential within a post.

Automod sends up to 200 consecutive block additions and removals in a single `com.atproto.repo.applyWrites` request. A single change uses `createRecord` or `deleteRecord`. Each group checks the repository revision. Automod also verifies the subject and record CID of every removal against its snapshot. A run with 1,000 new blocks needs five write requests. Bluesky still charges the rate limit per record.

Before each request, Automod saves all intended changes in one SQLite transaction. It saves confirmed ownership and individual history entries together before reporting progress. If a response is lost or incomplete, the next check reconciles the saved keys against the repository before continuing.

Private mute settings use separate AppView requests. Automod rechecks up to four accounts together, sends independent changes concurrently and waits for all results before continuing. If one fails, confirmed changes are kept and no new group starts in that attempt.

### Measuring live likes

`node testing/jetstream.mjs 30` samples the public [Jetstream](https://bsky.network/docs/jetstream/) likes feed for 30 seconds. Optionally pass one or more post AT URIs after the duration. Filtering by post happens locally. The script prints aggregate payload size, event counts and a daily bandwidth projection. It uses no credentials, saves no events and makes no moderation changes. The projection measures decoded JSON bytes and will vary with traffic.

The hosted service keeps scheduled scans. The stream can select likes across the network, but it cannot request just the posts in your rules. Deletes omit the original post, and reconnects may replay events. A live consumer would need to coalesce changes, verify the current matches against Bluesky and periodically rescan to cover missed events.

## Tests

```bash
npm ci
npm test
npm run test:properties
```

The Node suite runs offline against simulated repositories, OAuth and temporary SQLite databases. It includes property tests. The command model generates sequences of policy edits, interruptions, recovery, release, submissions, pruning and Undo. After each step it compares remote blocks, write attempts, queued jobs and ownership with an independent model. Generated command sequences also check overlapping mute scopes, list changes, unavailable sources and interrupted undo across retries. Scheduler tests advance a simulated clock across retry deadlines and authorization failures.

Set `FC_RUNS` to increase generated cases. Replay a failing property with its reported seed and shrink path. For command sequences, also set `FC_REPLAY_PATH` to the reported `replayPath` when present.

```bash
FC_RUNS=2000 FC_SEED=83 node --test testing/commands.property.test.mjs
FC_SEED=123 FC_PATH='0:1' node --test --test-name-pattern 'stateful block histories' testing/reconcile.property.test.mjs
```

### Browser and mutation tests

Run these in a Git checkout with OpenSSL and Playwright's browser dependencies installed. On a fresh Ubuntu runner, use `npx playwright install --with-deps chromium firefox` for the first command.

```bash
npx playwright install chromium firefox
npm run test:browsers
npm run test:mutations
```

Firefox and Chromium use a temporary HTTPS dashboard and simulated Bluesky sign-in. The tests download the browser-specific package and run its popup in a separate browser context with simulated tab and extension storage APIs. They exercise pairing, cancellation, blocking, release, unpairing, rule editing, history and mobile layout. They also disconnect the progress stream during an active run and check that reconnecting recovers missed changes while retaining unsaved edits. Both engines exercise the packaged controls on simulated Bluesky pages, including recycled posts and same-author replies. A separate Chromium test installs the unpacked extension with the optional site pre-granted in a disposable profile and saves a named rule through the real dashboard API. Native permission prompts and Firefox installation need a separate check.

The mutation runner copies tracked files to a temporary directory, verifies each baseline, injects one known regression at a time and requires its designated test to fail. A stale mutation or surviving change fails the run. The count measures detection of those specific regressions.

GitHub Actions runs the Node suite on Node 22, 24 and 26, plus the browser and mutation checks on Node 24.

## License

Bluesky automod, including the dashboard, CLI and browser extensions, is licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`).

If you run a modified version as a network service, prominently offer everyone who interacts with it remotely a way to download the corresponding source for that version at no charge. See section 13 of the license.
