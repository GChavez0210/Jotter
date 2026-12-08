# Changelog

All notable changes to Jotter are listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- **Rename and merge tags.** A pencil action on every tag in the tags-and-links view opens a dialog that previews how many notes and tags a rename would rewrite, warns when the destination already exists (a merge), and applies the change as recoverable bulk edits: frontmatter lists and inline tags, including nested children (`a` → `x` turns `a/b` into `x/b`), matching case-insensitively and never touching headings, wikilink and URL anchors, escaped `#`, code, or HTML comments. A note that changed since the plan is skipped whole and reported; **Undo last tag rename** reverts every note at once; an interrupted rename is reported at the next launch. A disk apply of an edit at the start of a line after CRLF no longer skips silently.
- **Configurable Markdown formatting.** The command palette's new **Format note** runs the rules you opt into over the open note, behind a line-diff preview, as one undo step. Seven starter rules: trailing whitespace (two-space hard breaks stay), consecutive blank lines, heading marker spacing, closed ATX headings, `*`/`+` bullets as `-`, list marker spacing, and quote marker spacing. YAML frontmatter, fenced and indented code, inline code, and HTML comments are masked while the rules run, so their content is never rewritten. Formatting is explicit only; automatic and vault-wide formatting are deferred.
- **Undo the last extraction across both files.** The command palette's new **Undo last extraction** moves the note the extraction created to the trash — only while its text is still what Jotter wrote — and puts the original text back into the source without touching anything else. A source whose link is already gone, for example after the user undid the replacement with `Ctrl+Z`, only gets the note removed. The undo stops before writing when the new note changed since creation, when the link appears more than once in the source, or when the source cannot be updated, and an interrupted undo is reported at the next launch.

### Fixed

- Bulk edits carry the vault generation through IPC and stop after a vault switch. Opening, creating, or closing a vault clears link, tag, and extraction undo records.
- Extraction undo saves the restored source before trashing its destination. The destination's content is checked under the vault write lock; failed saves retain recovery, and typing made during trash IPC stays in an editable tab.
- Markdown formatting preserves indented code at the start of a note and literal private-use mask characters. Frontmatter detection uses the editor's property parser.
- Tag renames follow descendants of nested parent tags and protect ATX and setext headings. Recovery records validate the required fields for each operation kind.

### Changed

- **Quick capture cannot race an open note.** A capture entry for a note with an open tab now goes through that tab: the note on screen takes it in the editor, and a background tab takes it through autosave. Only notes with no open tab are appended on disk, so the watcher can no longer reassert a tab's text over a just-appended entry.
- **Link rewrites refuse notes that changed since the plan.** The link-update plan now carries each affected note's text, and applying the edits skips a note whole when its text no longer matches, so a concurrent CLI or sync edit elsewhere in the note is never merged into the rewrite. The applied text comes back with the result, so **Undo last link update** checks its rewrites against the disk the same way.
- **Standalone files save with the same revision discipline as vault notes.** The save sends the text the editor believed was on disk; a conflicting disk copy and the baseline reach the standalone version history before the local text is written.
- **Creating notes and folders checks the vault generation**, like saving and importing already did, so a create cannot land in a vault that was switched mid-flight.
- **A CLI rename that dies midway is reported.** The CLI records a rename-with-links before it starts and clears it when it finishes; the desktop takes the record when the vault opens and reports which rename may have left stale links. The desktop and the CLI now share one core rename operation that moves the file, the version history, and the AI note selection together.
- Extraction, rename-with-link-updates, link-update undo, and Markdown import record into one shared pending-operation journal in app data. The record is flushed before the first write and reported at the next launch if Jotter closed mid-operation.

### Fixed

- Capture uses editor-normalized line endings, rejects a mounted editor's refusal instead of changing only its tab, and isolates each entry in undo history. Closed-note appends serialize with tab reads and recheck the target after autosave, including when a tab opens during IPC.
- Link updates and undo adopt their own disk writes into background tabs instead of invoking watcher reconciliation, which could overwrite the completed update. Disk-baseline refusals count as skipped links in both desktop undo and CLI rename results.
- Standalone saves preserve an available editor baseline even when the disk file disappeared, and stop on other disk-read errors rather than overwriting unreadable content.
- Interrupted-operation messages remain visible together until dismissed, including on file-association startup. Failed post-rename work retains its journal record. Journal entries expire at 24 hours and stale or malformed entries are pruned.
- CLI rename records must reach disk before the rename starts. Reporting uses the vault write lock so it cannot consume a live operation or double-report concurrent reads. Reports do not assume the rename happened; startup prunes expired records even for unopened vaults without touching live writers.

## [0.8.3] - 2026-12-07

### Added

- Open standalone Markdown files without a vault from the file picker, the operating system, or `Ctrl+Shift+O`. Edits save to the original file. Files inside a known vault open in that vault.
- Import Markdown files through the sidebar or drag and drop. Dropped files require confirmation and name the destination vault. Imports preserve originals and add a suffix instead of overwriting existing notes.
- Standalone files offer **Import to vault**, with a choice of recent vaults or another folder.

### Changed

- Local editor changes take priority over delayed sync updates for as long as the edited tab stays open, including after autosave. Conflicting disk text is preserved in version history when enabled and available.

### Fixed

- Upgrade `serde_json` to 1.0.157 to address RUSTSEC-2026-0649 and RUSTSEC-2026-0650.
- Turning AI off hides Ask your vault, editor AI actions, command palette entries, and AI configuration controls. The enable switch remains available in Settings.
- External updates no longer interrupt local typing with a reload prompt. Reads in progress recheck local edits before replacing editor content.

## [0.8.2] - 2026-12-06

### Changed

- **Copy mode stays visible.** Choose Markdown source, Plain, or Rich from the status bar. Settings → Copy shows an example of each format.
- **Note headers show one prominent title.** When the note starts with an H1 matching its file name, the header shows the file name as compact metadata. The Markdown file stays unchanged.
- **Note actions stay visible.** Open version history or add a property from the Note actions menu. The word count stays in the status bar.
- **Navigation uses clearer labels.** Open note searches note names; Search content searches their text. The right panel labels its Note, Calendar, and Trash sections.
- **First-run setup explains vaults.** Creating a notes folder is the primary action, with opening an existing folder alongside it. Forms keep usable input sizes in narrow windows.
- **Ask your vault offers guidance.** Select readable notes before sending a question, or use an example to fill the composer. Access changes clear the previous question and answer.

### Fixed

- Search failures show an error and a retry action instead of reporting no matches. Cleared and superseded searches ignore late replies and errors.
- Note tabs support Left/Right, Home/End, and Enter or Space, with one tab stop and focus recovery after closing a tab.

## [0.8.1] - 2026-11-27

### Added

- **Ask your vault button and shortcut.** Open the panel from the sidebar or with `Ctrl+J`. Note selection and indexing sit beside your question, the panel names the providers that receive your notes, and numbered citations open the note at the cited line.

- **AI folder.** Jotter creates an `AI` folder with notes for instructions, context, preferences, and workflows, plus folders for assistant logs and results. The MCP setup prompt has the assistant interview you and fill in your context.

- **Notes AI can read.** Select the notes, folders, or whole vault that Ask your vault and MCP assistants may read, in Settings → AI or the Ask your vault panel. Add `ai: false` to a note's properties to block it, including from Rewrite, Translate, and Summarize.

- **OpenCode Go compatibility.** Jotter identifies itself in API requests and keeps a stable routing session while the Ask your vault dialog is open.
- **Separate embedding URL.** Ask your vault can use a different base URL for embeddings. By default it uses the selected embedding provider's saved URL.

### Changed

- **Ask your vault composer.** The send button sits inside the input. Enter sends the question and Shift+Enter adds a line.
- **Sidebar and AI settings.** The Ask your vault button sits above New note. The Search notes box has more space below it, and AI setup and access descriptions are shorter.

- **MCP setup prompt.** The copied instructions explain note selection, `ai: false`, protected instructions, and the AI folder destinations. Read-only connections interview you and propose context for you to save.
- **Ask your vault and MCP start with nothing selected.** After upgrading, select notes before you use them. Until then, assistants see only the AI folder, once you set it up. Ask your vault deletes the stored passages of unselected notes. The other `jotter` commands still read the whole vault.
- **MCP assistants change notes only in the AI folder.** Instruction notes need a separate switch. Over MCP, `append_to_daily` writes to `AI/Daily/` instead of your daily note.
- **`_context` moves into `AI`.** Set up the AI folder to move your shared context and saved conversations.

## [0.8.0] - 2026-11-22

### Added

- MCP can stay on a single vault with `--lock-vault`. Use `--write-folder` and `--allow-write-tool` to limit where an assistant can write and which write tools it can call.

### Changed

- Remote images are off by default in Live Preview, rendered notes, and exports. Enable **Load images from the web** in Settings if you want them. Exported HTML also blocks scripts.
- Jotter asks for native approval before opening an unfamiliar vault or creating a vault in a new location. Calendar exports and backups use destinations approved through the native picker. **After upgrading, select existing calendar and backup destinations again once.**
- Editing a note does less link indexing work. Ask Your Vault checks indexed files before embedding the question and loads vectors once after rechecking for edits and deletions.

### Fixed

- Autosave checks that the editor still belongs to the active vault and that the disk copy has not changed. When an external edit conflicts, Jotter keeps the local edits and prompts you to choose which copy to keep.
- Desktop and CLI/MCP coordinate writes to the same vault when they share a Jotter app data directory. A failed vault switch leaves the previous vault open, and failed index updates retry in the background.
- Clipboard images use their actual format, and Jotter compresses PNGs so typical 4K captures preview correctly.
- Backup retention handles old and new filename formats together. Backup timestamps use UTC, and quick capture preserves Windows line endings.
- CalDAV no longer follows redirects. Updated SQLite and URL dependencies and added dependency auditing to CI.

## [0.7.1] - 2026-11-22

### Fixed

- Linux installers build with the bundled `jotter` CLI. The desktop Cargo package is now named `jotter-desktop`, avoiding the sidecar name collision rejected by Tauri. Installed commands and application identity stay the same.

## [0.7.0] - 2026-11-21

### Added

- **The CLI and MCP server ship with the app.** The Windows `.exe` and `.msi` and the Linux `.deb` install the `jotter` command next to Jotter and put it on `PATH`, so `jotter --vault ~/Notes mcp` works without building from source. The `.exe` adds it to your user `PATH`, the `.msi` to the system `PATH`, and uninstalling removes the entry. Open a new terminal after installing.
- **The CLI finds your vault.** Without `--vault` or `JOTTER_VAULT`, `jotter` uses the vault last opened in the app, so `claude mcp add jotter -- jotter mcp` is the whole setup.
- **Switch vaults from an assistant.** The MCP tools `list_vaults` and `open_vault` list the vaults Jotter has opened and switch the server to one of them. `jotter vaults` prints the same list. Only vaults the app has opened are accepted.
- **Assistants can edit notes.** New MCP tools and CLI commands: `edit_note` (`edit`) replaces exact text, `set_properties` (`props`) sets frontmatter properties, `update_tags` (`tag`) adds and removes frontmatter tags, and `append_to_daily` (`daily`) adds to today's daily note, creating it from your daily template. Every change keeps the previous text in version history.
- **One note per conversation.** `save_conversation` (`save-conversation`) keeps an assistant's decisions and summaries in `_context/Conversations/<date> <title>.md`, adding to the same note for the same title. `get_context` lists the five most recent.
- **MCP setup prompt.** Settings → AI shows where the `jotter` command is installed and a prompt to copy into an AI assistant. The assistant uses the prompt to add Jotter's MCP server to its own configuration, read-only if you choose.

### Fixed

- CLI property edits preserve multiline values and recognize quoted keys; tag updates normalize case variants. MCP setup commands escape paths for PowerShell and Bash/Zsh. The Windows `.exe` installer handles successive updates with active MCP clients and requires closing them before uninstalling.

### Changed

- A running MCP server reuses its search and link indexes until a note changes, so repeated searches on a large vault return faster.

## [0.6.0] - 2026-11-16

### Added

- **Capture profiles.** Quick capture can add an entry to a chosen note or create a new note for it. Idea, Task, Meeting, and Journal presets are included, and each profile has its own folder, note name, and text. Add profiles in Settings and pick one in the capture window.
- **Template clipboard and conditionals.** Templates can use `{{clipboard}}` and `{{text}}`, and `{{#if name}}…{{else}}…{{/if}}` keeps one branch depending on whether a variable has text. Existing variables and prompts behave as before.
- **Markdown table editing.** `Tab`, `Shift+Tab`, and `Enter` move between cells and align the table. New command palette entries format a table, insert, delete, and move rows and columns, and set column alignment. Each operation is one undo step and leaves cell text unchanged.
- **Search filters and operators.** Search accepts `title:`, `body:`, `tag:`, and `path:` filters, `AND`, `OR`, `NOT`, `+`, `-`, parentheses, phrases with slop, and a prefix match on the last word while you type. Arrow keys move between results, and `Enter` opens the first.
- **Window size and position are remembered.** Jotter reopens its main window where and how large it was, including maximized. A saved position on a monitor that is no longer connected is ignored.
- **Extract selection to a linked note.** The command palette's **Extract Selection to Note** creates a note from the selected text and replaces the selection with a link, with an optional link back. The new note is written and read back before the source changes, the replacement is one undo step, and a crash mid-way is reported at the next launch.

### Changed

- Search builds snippets and highlight ranges from the index and no longer reads note files, so results always match what was ranked. Long lines show a window around the first match. Searches run on a worker thread, and a newer search cancels an older one.

### Fixed

- On Windows, deleting a note never removes it permanently. When Windows cannot move an entry to the Recycle Bin, for example from a low-integrity process or on a drive without one, Jotter now leaves it in place and shows an error instead of letting Windows delete it.

## [0.5.3] - 2026-10-30

### Added

- **Ask your vault.** Enable it in Settings → AI, choose an embedding provider and model, then open **AI: Ask Your Vault** from the command palette. Indexing sends notes to the embedding provider; answering sends matching passages to the chat provider and returns source links. OpenAI-compatible endpoints and Ollama support embeddings. The index stays outside the vault and can be deleted from Settings.
- **Shared context for AI assistants.** The CLI commands `context` and `set-context`, and the MCP tools `get_context` and `update_context`, share `_context/Context.md` across assistants. Updates preserve the previous text in version history; read-only clients cannot write it.

### Fixed

- Recheck Ask consent before sending passages to chat and between embedding batches. Exclude changed and deleted notes from answers, including deletions while a question is pending.
- Bind cached embeddings to their provider, endpoint, and model. Stop an operation if its embedding settings change. Existing indexes need rebuilding.
- Split long paragraphs and code blocks into bounded passages without breaking Unicode or source line references. Escape prompt content and attributes so note text cannot forge passage or question delimiters.
- Offer index cleanup when only notes have been deleted. Keep Ask and Settings dialogs separate and restore interface and accessibility test coverage.
- Keep backup settings readable after choosing a folder, including long paths and narrow windows. Shorten Vault descriptions in English and Spanish.

## [0.5.2] - 2026-10-29

### Added

- **Automatic updates.** Jotter checks GitHub for a newer release shortly after it starts and once a day, and an **Update** button appears in the status bar when one exists. It opens the release notes with **Install and restart**, which saves your open notes, downloads the update, verifies its signature against the key built into the app, installs it, and restarts. Nothing installs without your confirmation. **Settings → About** turns the daily check off and checks on demand, and the command palette has **Check for Updates**. A Linux `.deb` install cannot replace itself and points to the release page instead. The AppImage and the Windows installers update in place.
- **Calendar sync (CalDAV).** **Settings → Task calendar** can push open tasks with due dates to a CalDAV calendar such as Nextcloud, Fastmail, iCloud, or Radicale. Jotter sends changes one way, never reads the calendar, and deletes the events it created when a task is completed or removed. Use a calendar that holds only Jotter's events. The password stays in the system credential store.
- **Scheduled vault backups.** **Settings** can zip the whole vault into a folder you choose every 6 hours, daily, or weekly, and keep the newest copies you set. **Back up now** runs one on demand, and Settings shows the time of the last backup. Backups continue while Jotter sits in the tray. Each vault gets its own backup subfolder, and repeated copies use unique names. Existing flat backups stay untouched. Symlinks are skipped, and so is the backup folder when it sits inside the vault.
- **`jotter` command-line tool and MCP server.** Search, read, create, append to, rename, and delete notes, and read backlinks, tags, tasks, vault health, and version history, from a terminal or an AI agent, with JSON answers. `jotter mcp` serves the same operations to MCP clients. Writes keep the replaced text in the note's version history, deletes go to the Recycle Bin, and `--read-only` refuses every write. See the README for build steps.
- Release notes. A GitHub release's body is now the version's section of this changelog, so the same text appears on GitHub and inside the update dialog.

### Fixed

- Pause autosave when a dirty note changes externally until the user chooses which copy to keep. Keeping local edits resumes saving; reloading preserves the external copy.
- Keep CLI version history in the same vault folder as the app, including Windows short paths and macOS path aliases. Carry history through note and folder renames, and rewrite links to moved notes and attachments.
- Separate the desktop and CLI executables so workspace builds cannot overwrite either program.
- Isolate backups by vault, use unique temporary and archive names, and serialize manual and scheduled runs. Keep the displayed backup status current.
- Stop CalDAV deletes after an authorization failure and retain unsent events for retry.
- Serialize release uploads to preserve every platform in the update feed. Install only the update version confirmed in the dialog, handle Escape and shortcuts consistently, and translate updater errors.

## [0.5.1] - 2026-10-27

### Added

- **Split view.** **Ctrl+Shift+\\**, the title bar's split button, or **Open on the right** in a note's context menu puts a second note beside the first one. Each pane keeps its own cursor, scroll position and undo history, and the pane you last typed in takes the next note you open. Drag the bar between them to resize, or double-click it to even them out. **Show Rendered Preview Beside the Note** in the command palette shows the open note as it will export instead of a second note. A window too narrow for two text columns hides the pane until it is wide enough again.
- **Accessibility pass.** An axe audit runs over the app's main screens in every theme as part of the interface checks, and the findings are fixed: the editor's text box carries its own name for a screen reader, a tab is one control instead of a control inside a control, small buttons meet the 24 px target size, muted text meets AA contrast in light and dark, and a dialog keeps Tab inside it until it closes. The sidebar's edge and the split view's divider now move with the arrow keys, and reset with Home or a double-click, so neither needs a drag.
- **Linux builds.** A tagged release now ships an x86_64 AppImage and a `.deb` beside the Windows installers, and CI runs the Rust tests on Linux. The desktop draws the window frame, so Jotter leaves the title bar to it. The clipboard enables native Wayland data-control support with an X11 fallback; native platform testing remains pending. Global shortcuts need X11: Wayland lets no application claim one, so the summon hotkey and quick capture say so instead of failing quietly, and `GDK_BACKEND=x11` makes them work inside a Wayland session.
- **Note version history.** Jotter periodically keeps the previous saved text of a note so you can recover from unwanted edits. **Version history** in a note's header, or the command palette, opens a timeline of stored versions with what restoring one would change, and restores it in a click. Restoring keeps the text it replaces as another version, so it can be undone the same way. Versions live in the app data folder, never in the vault, and are thinned as they age: everything from the last day, one a day for a month, one a week for a year. **Settings → Vault → Keep version history** turns it off.

### Fixed

- Keep each note in one editor pane, route note actions to the focused pane, retain heading targets, and show external-change controls for either note.
- Validate vault paths before reading or snapshotting history. Abort restoration when pending edits cannot be saved or the current text cannot be preserved.
- Preserve history on rename, including timestamp collisions, and give missing notes a full retention period from their first detected absence.
- Keep printing, word counts, shortcuts, and keyboard tab closing consistent with the visible note. Stabilize accessibility audits across theme changes.

## [0.5.0] - 2026-10-24

Windows builds now ship for both x64 and ARM64.

### Changed

- Default note names use local time instead of UTC, so a note made in the evening no longer carries tomorrow's date.
- Each window may call only the backend commands it needs. The quick capture window can read settings and hide itself, and nothing else.

### Removed

- Remove Mica and all app-level backdrop integration, including its setting, state, IPC commands, theme tokens, and direct dependency. Use opaque window surfaces on every desktop.

### Added

- **Callouts and footnotes.** Obsidian callouts (`> [!note]`, `> [!warning]-`, and the other 11 types and their aliases) render as colored boxes in Live Preview and in HTML and PDF export, with custom titles and a fold chevron for `+` and `-` callouts. Footnote references show as numbered superscripts that jump to their definition, numbered the same way as in export. A `-` callout starts closed only in HTML export; the editor keeps every callout open so it stays editable.
- **Templates.** Any note in the templates folder (**Settings → Vault**, default `Templates`) can start a new note from the command palette or a folder's right-click menu. `{{date}}`, `{{time}}`, `{{title}}`, and `{{prompt:Label}}` fill in, and each prompt gets its own field.
- **Vault health report.** **Check vault health** in the command palette lists broken links, attachments no note uses, empty notes, and duplicate titles. Broken wiki links offer to create the missing note, and unused files and empty notes move to the Recycle Bin after a confirmation. Notes in the templates folder are left out.
- **Quick capture.** A global hotkey (default `Ctrl+Alt+N`, set in **Settings → System**) opens a small window that appends text to an inbox note without bringing up the main window. When the inbox note is open, the entry goes into the editor, so unsaved typing is kept.
- **Update links on rename.** Renaming or moving a note that other notes link to asks whether to rewrite those `[[wiki links]]` and Markdown links. Aliases, headings, and embeds are kept, and a moved note's own relative links follow it to the new folder. **Undo last link update** in the command palette puts the links back.
- **Right panel.** The calendar and Recently deleted moved from the sidebar to the right panel, and the editor gained find and replace.
- **Settings file.** Settings live in the app data folder, and **Settings → System** exports and imports them, leaving out this computer's own entries such as the last vault.
- **Task reminders.** Jotter shows a notification when a task comes due, even while the window sits in the tray.
- **Outline panel.** The note panel on the right lists the open note's headings above its backlinks. Click one to jump to it, and the heading your cursor sits in stays highlighted as you move through the note. Headings inside code fences and YAML frontmatter are left out, and indentation is relative to the note's own shallowest heading, so a note written entirely in `##` does not start indented.
- **Pinned notes.** Right-click a note and choose **Pin to top** to keep it in a Pinned section above the file tree. Pins keep the order you made them, follow a note through a rename or a move, and survive a trip to the Recycle Bin and back. They are stored per vault in the app data folder, so they never appear in the vault or travel to another computer through a sync folder.
- **Narrow windows.** The window now resizes down to 480 px wide, so Jotter fits beside another app. Below 608 px the sidebar steps aside to keep the text column readable, and showing it again widens the window by just enough to fit both. Widening the window brings the sidebar back on its own, unless you collapsed it yourself. Below 600 px the title bar trades its text labels for icons so the window controls stay reachable. The note panel on the right yields its width before the sidebar does, so a narrowing window keeps the file tree longest.
- **Single instance.** Launching Jotter while it already runs brings the open window to the front, including from the tray or a minimized state, instead of starting a second copy.
- **Close button and tray settings.** **Settings → System → Keep Jotter in the tray** controls the tray icon, and **Closing the window** chooses between quitting and hiding to the tray. The summon hotkey no longer forces either one. Choosing to hide turns the tray icon on, so the window always has a way back. The tray menu's Quit still exits after saving.
- **Line numbers.** **Settings → Editor → Line numbers**, or the command palette, shows a number beside each line. Numbers line up with the first row of headings, code blocks, and tables, and the text column stays centered.
- **Spanish interface.** **Settings → Appearance → Language** switches menus, dialogs, and messages between English and Spanish without restarting. **System**, the default, follows the OS language and falls back to English. Dates, month names, the tray menu, and native save dialogs follow the chosen language. Error text from the Rust backend stays in English.
- **Bring-your-own AI.** Settings → AI connects an OpenAI-compatible endpoint, Anthropic, or a local Ollama model. It is off by default and needs no Jotter account. The command palette and the selection toolbar open an AI panel that summarizes, rewrites, or translates the selection or the whole note. The panel previews the result, then replaces the text or inserts the result below it as one undo step. API keys stay in the OS credential store and go only to the address they were saved for. Code, links, math, tags, and frontmatter pass through unchanged. A **Writing style** box holds your own style instructions, prefilled with an example, and the **Polish** rewrite applies them.

- Expand Settings → System → CSS snippets with setup steps, a working CSS example, scope, and undo instructions.

- Prepare desktop portability: native cross-platform dialogs, persistent OS data paths, Mac shortcut hints, opaque native Mac frame, app icon, and macOS CI. Preserve shared-vault filename safety. Fix spelling reload/persistence and case-sensitive rename protection.

- **Calculations.** A line ending in an arithmetic expression and `=` shows the result; `Tab` or a click inserts it. ```` ```calc ```` blocks show a result for each line, with variables, `sum`, `total`, and `prev`. HTML export and Print to PDF write the results after each line.
- **Properties form.** The note header edits YAML frontmatter as typed fields: text, list, number, checkbox, date, and date and time. Edits rewrite only the changed property and join the undo history. Live mode hides the raw YAML.
- **Outliner.** `Alt+↑`/`Alt+↓` move list items with their children, `Tab`/`Shift+Tab` nest and un-nest them, margin arrows fold them, and `Ctrl+.` zooms into one item. The command palette has zoom, fold all, and unfold all.
- **Cloud folder sync.** Jotter detects Dropbox, OneDrive, Google Drive, Box, and iCloud Drive vault folders, lists conflict copies in a Sync conflicts sidebar view and the status bar, and shows the detected client in Settings → Vault. The README describes the setup.
- **Task due dates and calendar file.** Checklist items with `📅 2026-11-01`, `due:2026-11-01`, or `[due:: 2026-11-01]` go into the index. Live mode shows them as chips that turn red when overdue. Settings → Vault picks an `.ics` file that Jotter keeps current with open tasks.
- **Tags and links view.** The Notes sidebar can list notes by nested tag, with each note expandable to the notes it links to.
- **Spelling dictionaries.** Jotter checks spelling with bundled Hunspell dictionaries for English (US and UK), Spanish, French, German, Portuguese (Brazil), and Italian. Each vault picks its languages in Settings → Editor, and a note's `lang` property overrides them. Right-click an underlined word for suggestions or to add it to the personal dictionary. User `.aff`/`.dic` files add more languages. The previous WebView checker remains available as the System option.
- **Home page.** With no note open, a page of note cards shows recently opened, edited, and created notes, the most linked notes, and a daily Rediscover pick. Sections are customizable per vault.

## [0.1.1] - 2026-10-19

### Fixed

- Failed saves keep dirty tabs, the window, and the vault open. Window close requests and tray Quit wait for successful saves, including edits made during an earlier save.
- Clipboard cuts and pastes cancel if their destination document changes while IPC is pending.
- Vault operations reject links and Windows junctions below the chosen root. Scans skip reparse points and directory cycles.
- Unicode note names no longer panic. Folder names containing `_` or `%` no longer affect unrelated index rows or edit history.
- External edits use a newer filesystem modification date without deleting in-app history.
- Image previews reset across vaults and attachment changes. The cache has a size limit and rejects stale responses.
- Rich blocks respect Markdown code and container context. Printing uses light diagram colors and excludes export-document styles from the app.

### Changed

- Batch index updates resolve links once per transaction. Rich-block reparsing and tag/statistics scans defer work while typing; selection-only changes reuse document statistics.
- Recycle Bin enumeration runs off the UI thread and refreshes independently of autosaves.
- Production bundles use minification and a Content Security Policy. Tantivy 0.27 removes the affected `lru` dependency version.
- Closing the window saves pending edits before the window closes.
- HTML export renders the note on the frontend before saving, so `export_active_note_html` takes finished HTML instead of Markdown.
- The Markdown export renderer (comrak) enables its `math_dollars` extension.

### Added

- Frontend regression tests, filesystem/index regressions, and an isolated WebView2 desktop verification script.
- **Math.** Live Preview renders `$…$` inline math and `$$…$$` display math with KaTeX. Placing the cursor in a block shows its source with a rendered preview below.
- **Mermaid diagrams.** ```` ```mermaid ```` blocks render as themed SVG through Pele. Invalid diagrams show the error message and line number.
- **Math and diagrams in export.** HTML export and Print to PDF render math and diagrams. HTML files use MathML, so they need no fonts or stylesheets.
- **Daily notes.** `Ctrl+Shift+D` and the command palette open or create today's note in `Daily/` from a template note. The folder and template path are set in Settings → Vault.
- **Recently deleted view.** A sidebar view lists the open vault's notes and folders in the Recycle Bin and restores them to their original paths.
- **Typo-tolerant search.** Full-text search matches words within one or two edits and ranks exact matches first. Highlighted snippets mark the near-match words.
- **Spell check.** The editor checks spelling against the operating system's languages. Toggle it in Settings → Editor.
- **Summon hotkey and tray icon.** An opt-in global hotkey (default `Ctrl+Alt+J`) shows or hides Jotter from any app. While it is on, Jotter stays in the tray, and closing the window hides it.
- **CSS snippets.** `.css` files in `%LOCALAPPDATA%\Jotter\snippets` load on top of the theme, each with its own toggle in the new Settings → System page.
- **License.** Jotter is licensed under MIT (`LICENSE-MIT`).

## [0.1.0]

First release: Markdown vaults compatible with Obsidian, Notepad-faithful copy modes, Live Preview, wikilinks and backlinks, tags, full-text search, the quick switcher, the calendar view, focus modes, image paste, and HTML and PDF export.
