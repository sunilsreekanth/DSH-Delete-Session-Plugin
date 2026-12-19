# Permanent session delete

A small, self-contained DeepSeek Harness plugin that adds **Delete permanently…** to a session's right-click menu. It is the actual deletion counterpart to the built-in **Archive** action.

## Use

1. Right-click a session in the workspace sidebar.
2. Choose **Delete permanently…** (red, below the built-in actions).
3. Read the confirmation and choose **Delete permanently**. **Cancel**, Escape, or clicking the mask leaves everything untouched.

The success toast confirms what was deleted. If you delete the conversation currently on screen, DSH opens a fresh session so you are not left looking at a dead chat. If the action is refused, the dialog stays open and explains why. If the OS refuses to erase the staged files after the session has already been detached, DSH shows an **incomplete-deletion** notice with the exact leftover folder to remove manually after quitting DSH — that case is not reported as success.

## What it deletes

After confirmation, for a deletable session:

- the session's own log directory under DSH's session store (all format generations and the directory itself);
- any sub-sessions it created, found by following the persisted `parentSession` links;
- its entry in the workspace registry, plus any archived or pinned marker for it and its descendants;
- its durable session projection checkpoint (the saved title and other cached projections);
- process-local parsed-log cache entries for it.
- for an idle session that DSH still keeps resident in memory, its live Session-store entry (detached through DSH's own `liveEntryFor` capability before the files move).

The session disappears from the sidebar and from Archived. DSH's SQLite search index reconciles against `sessionPersistence.list()` on search, so deleted text is no longer searchable through DSH.

## What it does not delete

- **Files the session created or edited in your folders**, including code, documents, and downloads. Deletion is not a workspace rollback.
- **Shared attachment/image blobs.** DSH stores attachments centrally; this plugin does not garbage-collect that store.
- **Git worktrees or external services** the session may have used.
- The empty project directory left behind in DSH's session store, if it has no other sessions.

It is not a secure-erase tool: it removes DSH's live files and references, not backups, filesystem snapshots, or forensic remnants on the drive.

## Availability and safety

- The action appears for persisted sessions, including archived ones and idle sessions DSH still holds resident in memory. **Running sessions are refused** (the Host checks the live Agent status again at click time), and the menu keeps a disabled row explaining that the session must finish or stop first. If DSH still holds an idle session in a way this version cannot release, the Host refuses and the disabled row says to restart DSH rather than deleting underneath it.
- An idle conversation currently on screen can be deleted. After the Host detaches it, the Client opens a new Session; the deleted conversation is not shown again.
- If the selected session has sub-sessions, they are deleted with it and the dialog tells you how many. Idle resident descendants are detached like the parent. If any descendant is running, or still held in a way this version cannot release, the whole request is refused and nothing is removed.
- The server rechecks existence, liveness, and the requested confirmation. Renaming each session directory into a private staging directory happens before registry cleanup; the staged data is then removed. Deletion is reported as complete only when that erase succeeds; otherwise the response carries `complete: false` and the leftover staging paths, and the Client presents it as a failure with the path rather than as a success toast.
- Only the session's own directory, derived from DSH's persistence snapshot (never from a client-supplied path), is touched. Requests require the normal authenticated same-origin Web session and a plugin-specific header.
- No network calls, telemetry, install scripts, runtime dependencies, or background processes.

## Compatibility

Written for DSH **0.3.0-rc.3** with its JSONL session persistence, workspace registry, projection cache, and Client context-menu service. It uses a few version-specific integration points (`sessionPersistence.root`, cache maps, projection table, and `sessions.liveEntryFor`), so the manifest constrains `engines.dsh` to the 0.3 line. Recheck and retest after a DSH upgrade.

The plugin's own code is platform-neutral: the Host uses only portable Node.js built-ins (`node:crypto`, `node:fs/promises`, `node:path`) and session paths supplied by DSH; the Client uses standard browser `fetch` and React. There are no shell commands, drive letters, registry access, native binaries, or OS-specific branches. It is written to run on macOS, Linux, and Windows wherever its supported DSH version runs. Live verification and the screenshots used during review were on Windows; macOS and Linux have not been executed in this workspace. Windows 7 is not a supported target of current Node.js/Electron-based DSH builds and is not claimed here.

DSH 0.3 has no public API for evicting an *idle but resident* Agent from its in-memory registry. For such a session the plugin removes the durable data and detaches the live Session, but DSH may keep an unreachable idle Agent stub until the app restarts. Running Agents are never detached.

No configuration is required. Disable or remove the bundle to remove the menu action and both routes.

## Development

The tests create only disposable temporary files and fake the Host services; they never open your DSH profile or real sessions. With Node.js 18 or newer:

```sh
npm test
```

## License

MIT. See `LICENSE`.
