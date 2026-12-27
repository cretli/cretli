# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Sign a new phone in to the Crejt Cretli app from the chat: ask an agent for the pairing code and it shows a card with **Pair new phone**. The QR code appears only after you click and is never sent to the agent.
- An Android device can belong to several projects or to all of them, also ones added later. Choose under **Projects** on the device in Settings → Android or in the chat card. “Use in this project too” now adds only that project, and connecting the same device from a second project no longer creates a duplicate that blocked the device helper.
- Connect an Android phone or tablet without leaving the chat: an agent can show a card that installs the device helper over USB (in the Crejt Cretli app) or pairs over Wi-Fi, then adds the device to the test pool.
- The Cretli device helper keeps the screen of an unlocked Android device on, by default while it is charging. Choose off, while charging or always in the helper app. It works without a connection to the server.
- Unused weekly plan limits no longer expire silently: an optional alert (Settings → Usage, off by default) comes 48 h and 12 h before the reset when at least 20% is expected to go unused, separately for each account. Usage → Limits keeps the unused share of the last 8 weeks.
- Offers with a deadline (a one-time limit reset, a promotion) on Usage → Limits, with reminders on adding, 48 h and 6 h before the end. Agents can add one with `usage_offer_add`, an optional JSON feed on the same computer can supply them, and only you mark them used or skipped.
- Android test devices running the Cretli device helper come back after a restart without a cable: the server sends the helper a signed request before `adb connect` and retries offline pool devices with growing pauses. It sends nothing while a device is leased. Adds owner endpoints for the installer (server public key, helper APK with SHA-256, marking a device); see [docs/android-device-helper.md](docs/android-device-helper.md). The installer in the phone app is not there yet.
- Android live view shows who works on the phone and where: a green frame while an agent or a test acts (blue for you, yellow while waiting, red after an error), with markers for taps, holds and swipes. Demo mode slows the markers down for presentations.
- Phone companion API: an image upload can carry an `attachmentKey`, so sending it again after a lost response does not add a second copy. A device revoked while its request is being processed can no longer write a report or image.
- The panel adapts to Android apps that implement only part of the native bridge: with a `features` list in the activation reply it starts and offers only those functions, and an unsupported command no longer switches the bridge off (see [docs/companion.md](docs/companion.md)).
- The new Crejt Cretli Android app keeps the panel's system functions: file and camera pickers, microphone, sharing text and images into a chat, local notifications that open their chat, and clipboard images (see [docs/companion.md](docs/companion.md)).
- The Crejt Cretli Android app has a floating bubble: from any app, write or dictate a note, add screenshots and send it as an idea to a project, also when the server is unreachable (see [docs/companion.md](docs/companion.md)).
- The Crejt Cretli bubble can show the icon of the project whose app or site is open, and start a new chat in it: the chat opens in the panel with the note and screenshots in its message box, and you send it. Needs the next version of the app (see [docs/companion.md](docs/companion.md)).
- A changed project icon, name, colour or folder shows up in windows that are already open, without a reload. The Scheduled view shows project icons.
- **Scheduled** in the More menu lists everything postponed for later in all projects: grouped by day, with change time (including quick choices), cancel, open chat and a folded history. A chat with a scheduled wake-up shows a clock and date in the chat list, and archiving it asks first.
- Agents can read Google Play install statistics with the read-only `play_install_stats` tool, once the owner has connected statistics in Settings → Google Play.
- Agents can read the Google Play store listing (`play_listing`) and propose new texts, screenshots, icon or feature graphic (`play_request` action `listing`); it is sent for Google review only after the owner approves the card, without using a browser.
- Dictated messages are marked automatically: text from the composer microphone (browser, server transcription or Crejt Voice) and from voice mode shows a **Dictated** chip, and the agent is told to expect recognition errors. Remove the chip to send the text as typed. Also in the new chat dialog. Crejt Voice can mark text dictated from its bubble too.
- Phone: pull the chat list or the project list down past its top to bring the first rows within reach of your thumb. The list stays there until you push it back up.
- Phone: the swipe that opens the chat list, and then the project list, now also starts a little further from the left edge, so Android's Back gesture no longer takes it over.
- Cretli Chrome 0.2.28 lets the owner approve navigation to a recognized Cretli address from chat until the extension disconnects. If Chrome needs a host permission, the popup prefills the address.

- Agents can use the desktop of the computer Cretli runs on (Windows and Linux), only with your consent: a card in the chat sets the level (look only or control), 5/15/30 minutes and an action limit, and you can pause, stop or take over at any time. New deferred tools `desktop_status`, `desktop_request`, `desktop_screenshot`, `desktop_click`, `desktop_move`, `desktop_drag`, `desktop_scroll`, `desktop_type`, `desktop_key`, `desktop_pause` and `desktop_release`. Off by default (`CRETLI_DESKTOP_ENABLED=1` and the workspace desktop switch). While an agent controls the desktop Cretli refuses changes to itself so the agent cannot approve its own access.
- Agent screenshots are private temporary files that disappear when the consent ends, after one hour at the latest, and at the next server start. This is the one place where desktop images are written to disk, because a harness can only read an image from a file.
- Desktop agent: *Watch* shows the agent's screen read-only (it never interrupts the agent) and *Take over* ends the agent's access and opens your own desktop session in one click, in the chat and in Devices → Desktop, also on a phone. Settings → Browser has the desktop-control switch and the allowed-applications list.
- Workspace Browser policy: an optional list of allowed Windows applications for desktop control (Linux cannot enforce it, so control is refused there while the list is not empty).
- Desktop on Linux: choose one monitor or all of them when the whole workspace is shared.
- Desktop agent on Linux: the agent sees and controls only the main monitor by default, at full sharpness; **More options** on the consent card allows all monitors.
- Pairing a phone for Cretli Admin signatures: the settings page on the computer finds the waiting phone by itself, without **Check again**. Comparing the code and confirming with a passkey stay as they were.
- While an agent uses the computer, the chat shows one slim toolbar row (time left, watch, take over, pause, stop) instead of a yellow box, and a computer icon next to the model. The icon of the chat account now appears there only when that account needs attention.
- Watching the agent: a green frame (yellow while paused) and markers show where the agent clicks, drags and types; typed text is never part of them.
- Watching the agent: the picture is sharp by default (one chosen monitor of a wide desktop arrives at full detail), a still screen is not sent again, and in full screen a zoomed picture uses the whole display.
- Desktop on Linux: connecting wakes monitors switched off by power saving and keeps them on until the session ends, so the preview is no longer black.
- Desktop on Linux: a toolbar button hides the computer's own pointer in the picture.
- Select an installed Ollama model for chat titles and quick replies on the Cretli server. Local requests use loopback only and never fail over to a cloud provider.
- Check local model status, request duration, errors and system-wide NVIDIA GPU usage in Auxiliary AI settings. Continuous titles follow user goal changes and quick replies filter repeated suggestions.
- Harness and model lists (new chat, chat toolbar, quick **+** menu, limit recovery card) show a separate group for each signed-in account when a harness has two or more. Choosing another account in an open chat starts a new chat on it. Turn this off in Settings → Accounts.
- With two or more accounts of a harness, a new chat starts on the least used one: the lists put it first and preselect it, by weekly plan usage. Exhausted accounts go last. Turn this off in Settings → Accounts to always start with the default account.
- The same lists show a small bar with the weekly plan usage of each harness or account, when the provider reports it. A mark on the bar shows how much of the week has passed, and the number next to it says how far usage is over (+) or under (−) an even pace.
- Temporary files in Settings → Diagnostics → Performance: usage of the system temp directory, the largest groups, an hourly automatic cleanup of known leftovers (off until you enable it), **Clean up now**, and one notification when usage passes 8 GB or 50%.

### Changed

- Delegations with `credential_profile_id: "auto"` first use the account whose weekly limit resets within 48 h with at least 20% expected to go unused, unless it is locked or nearly out of quota.
- Agents get their tool list without waiting for broken MCP servers: after a failed connection a server is skipped for one minute, then for longer, up to ten minutes, and is then retried in the background. Refreshing or testing it in Settings, or changing its configuration, tries again at once.
- The Watcher panel loads faster in projects with thousands of todos.
- A chat that is still being created shows your first message in full, in the same card as later in the conversation, with the progress next to it, instead of one cut-off line.
- The server needs much less memory with a long delegation and todo history: cached delegations and leaf file manifests share repeated text and use a compact layout, and the worker behind the model diagnostics is released after 5 idle minutes. The first report after that takes a few seconds longer.
- The server returns unused memory to the system after a peak such as its own start, also while agents are working. `CRETLI_MEMORY_RELEASE=0` turns this off (see [docs/server-diagnostics.md](docs/server-diagnostics.md)).
- Opening a task with subtasks shows where the work stands: how many are done, a bar with one segment per subtask, and the steps in plan order with their stages. The step in progress is highlighted and says whether an agent is working, a blocked step shows its reason, and long plans fold finished and later steps. Selecting a step opens it in the same window, with a way back to the parent.
- Chat cards look alike: the Watcher, network, Google Play, API key, usage, harness unlock, browser takeover and chat link cards use the same header, fields and buttons as the newer cards, and their buttons wrap on a phone.
- Answering a pinned decision closes its dialog at once. The answer is stored in the browser and sent in the background, with retries when the server does not respond and after a reload; a toast offers the undo and reports a refusal.
- New chats are stored on the device first: the dialog closes at once and the chat is in the list while the server is slow or unreachable, then it is sent exactly once. Applies to Cursor SDK, Claude, Codex, Qwen, CodeBuddy, DeepSeek and OpenCode; set `cretli-chat-outbox-create` to `0` in the browser storage to opt out. Messages in existing chats still need the experimental flag.
- The toolbar under the tabs (Chat, Terminal, Git and other panels) has half the space above and below its controls; the controls keep their height.
- The server resources icon is a live gauge: the needle and a colour from green through yellow to red follow memory pressure and CPU load, and the tooltip shows both percentages. Its dialog has a large dial, tiles for RAM, CPU, swap and memory stalls, bars for the largest process groups, and updates every three seconds.
- Watching an agent's screen has the Remote desktop controls: full screen with the floating bar (also in browsers without a Fullscreen API), monitor, frame rate and quality. *Follow cursor* keeps the cursor near the middle and changes to the monitor it is on.
- Phone: the header shows the project name above the chat title and keeps only the connection dot and **+** on the right. Notifications, decisions and server resources are at the bottom of the chat list drawer; the resources icon returns to the header when the server is short of memory.
- While an agent uses a Plasma desktop, the real screen shows it like the Chrome extension does: a green frame (yellow when paused), the agent's pointer, click rings, the name of the control and a badge with **Stop**. The agent's own pictures do not contain these markers.
- A finished desktop session says in the chat why it ended and whether the screen is locked again, with **Ask again** for a new consent card.
- With window access allowed, the desktop agent sees named buttons in KDE and Qt applications: Cretli turns on system accessibility for the session and restores the previous setting afterwards, also after a crash.
- Desktop agent on a locked screen: **Allow and unlock** responds at once and the same card becomes the signing step (fingerprint or passkey), instead of a second card further down the chat. The card is shorter, with rarely used settings under **More options**, and the chat says that screen access was allowed instead of showing only a play icon.
- Claude Agent SDK 0.3.355 with Claude Opus 5.6 and Sonnet 5.6. The `opus` and `sonnet` aliases now mean 5.6 in model comparison and cost estimates.
- A Google Play card that needs your approval only because the build folder is not trusted has an **Approve and trust the folder** button. For a release worktree it trusts the main repository and its worktrees, so the next release needs no card.
- **New chat** hides the separate account field when the model picker already offers that choice. Dialogs share heading alignment, field labels and text sizes. Escape closes an open dropdown first and returns focus to its control.
- The settled Google Play card in chat names the action and follows it to the end: **Running**, **Done** or **Failed** with the error code and the failed step (tests, lint, bundle, signature), instead of only the approval.
- Pending consent requests now stay at the top of chat when scrolled out of view. Each shortcut returns to its own card, and Google Play shortcuts show the package and version code. Long cards keep their headings visible.
- Desktop and Android previews share one set of controls in **Devices** and on their chat cards: toolbar, zoom, frame rate, quality, status line, full screen and floating bar. The desktop card gained monitor choice, touchpad mode, right click, drag, keyboard and clipboard. Giving back control of an Android device keeps the picture.
- Each Android emulator uses its own temp directory, removed when it exits, and its crash dumps no longer contain guest memory (about 1 GB per crash).
- `npm test` gives every test file its own temp directory and removes it afterwards, also when the run is interrupted.
- The sidebar archive of a workspace loads page by page as you scroll, instead of downloading every archived chat at once.
- **Archive chat** in the chat action drawer and the chat menu shows a 5-second countdown with **Cancel** and **Archive now** above the composer instead of a confirmation dialog followed by an undo toast.
- Linux with systemd 254+: each agent, shell and build runs in its own memory group (25% of host memory by default, `CRETLI_AGENT_MEMORY_MAX_MB`), so one runaway command no longer stalls the server. Existing units need `Delegate=yes` and `DelegateSubgroup=main` and a service restart.
- Decision cards can allow several answers: an agent sets `multiple` on `decision_request` when its options are not mutually exclusive, and the card shows checkboxes with a "Confirm selected" button. The agent receives every chosen option.
- Pending decisions of a chat are pinned above the conversation once their card has been scrolled past, and can be answered in a dialog without leaving the chat.
- The send countdown bar (decision cards, card deck, car mode) has a "Send now" button next to "Undo".
- GUI Use (off unless the server runs with `CRETLI_GUI_USE_ENABLED=1`): agents can read an Android app or a Chrome page as elements with refs, act on a ref, wait for the expected effect and see what changed (`android_read`, `android_find`, `android_tap` with a ref, `android_fill`, `android_wait`, `android_scroll`, `android_wait_dev`, `chrome_gui_*`). Consent, leases and domain rules still apply; Android text input stays ASCII and system dialogs are not read.
- A `cretli-android` agent skill and shared GUI rules (`docs/gui-use-agents.md`), linked from `cretli-chrome-ext`: tool choice, consent and denial, waiting, result checks and no raw ADB.

### Fixed

- Chat blocks (activity, tool calls, messages) keep the expand arrow, the time and the buttons on the first line when the header text wraps, instead of in the middle of its height.
- Opening a long chat and scrolling up to older messages: no message is skipped any more, turns stay in order when this device had an old copy of the chat, the text you read stays in place while older messages load, and a very long run loads in small steps instead of freezing the panel.
- Starting Cretli from an address that names an archived chat opens that chat instead of the last used one. If the chat no longer exists, a notice says so.
- Opening an archived chat from a link, a notification or the widget reads only that chat, not the whole archive, and a voice command reads only the archive of the workspace it names. Loading more of the archive no longer moves the rows you are looking at.
- Sidebar archive: an old chat archived on another device appears in an open archive section, a chat deleted while the window was disconnected disappears after reconnecting, a failed refresh repeats itself a few times, and scrolling during a refresh or past more than 1000 new chats skips nothing.
- Consent cards (Google Play, ports, browser, devices and others) say when approvals are paused because an agent controls the computer: which chat it is, with **Pause agent** and a link to that chat. The card becomes usable again by itself when the control ends. An expired session, a request that is already settled and a lost connection have their own messages too.
- Long consent cards can be answered in a window: **Open** on the card, or **Answer** in the bar above the chat, shows the full request with the buttons always in view.
- Starting a task from a decision card and preparing a Google Play release no longer freeze the server for up to two seconds; Git checks now run from a small helper process, and the worktree history is no longer copied on every start.
- The server no longer freezes for up to 1.5 s shortly after a start: checking the review badges of todos looks each todo up directly and no longer loads every todo's saved material into memory, and tidying up the Watchers gives way to other chats between projects. Diagnostics name the job behind a freeze instead of calling all of them a Watcher tick.
- Browser takeover card: a page wider than the phone view is shown whole instead of being cut off on the right, the login and password fields appear only when the page has a password field, and a page that asks for a security key or passkey says what to do.
- Remote desktop on Android no longer uses the low-latency canvas mode, which could leave the picture black in the phone app while the status said Live.
- Opening the usage and delegation statistics no longer freezes the server for up to several seconds: the reports keep a whole month of usage ready instead of reading it again for every panel, load it one day at a time, and give way to other chats between steps.
- A decision answered in the dialog now changes at once in every other place that shows the same card, such as inline in the chat: all of them show the undo countdown, can undo the answer or send it now, and then show the result without waiting for a refresh.
- Saving a todo and starting a delegation block the server for a much shorter time. A save encodes only the todos that changed, large data files are written in 1 MB pieces, and git, adb and process checks start from a small helper process: starting a command directly from a server that uses 2 GB of memory took about 70 ms each time.
- Agents working for another chat no longer freeze the server for up to a second or more: choosing a model, starting a delegation, sending a report and the host tests after an implementation read only what changed, and slow git and file scans leave room for other chats.
- The weekly plan-limit forecast no longer treats a single 1% step as fast use. It averages 6 to 24 hours of readings and allows for rounding, so `model_pick` stops penalising a harness that is well within its weekly limit. The 5-hour window works as before.
- The history of context sent to agents no longer grows past its 8 MB limit: repeated lists are stored once, so the first agent start after a restart does not have to read a file of tens of megabytes.
- The server no longer freezes for about 0.4 s when an agent starts or finishes, nor for about 0.3 s once a minute: the chat list status reads one short row per chat instead of the whole run history, and the chat archivist, stale decision cleanup and automatic resume skip old rows cheaply and give other work a turn.
- The Decisions panel no longer waits for Git: with several finished tasks awaiting integration the list could take over a minute on a busy computer. Cards now show at once, and the merge checks run in the background and update them.
- Cretli Chrome 0.2.39: the "Cretli agent" badge moves to another corner when the agent clicks something under it, such as the Save button in Play Console. Before, the click was refused.
- Text with several lines shared from the phone app, or sent to a new chat from its bubble, keeps its lines in the message box.
- The daily database backup copies the file once. Before, every write to the database restarted the copy from the beginning, so on a busy server with a large database it ran for more than an hour, wrote far more than the database size to disk and froze the server for several seconds at a time.
- The Watcher panel no longer asks the server for duplicate task proposals many times per second; repeated reads share one answer, like the rest of the panel.
- Less background work while Cretli is open: telling open windows about new chat history no longer copies the list of all chats every second, and a Watcher pass lets waiting requests through between projects.
- The server pauses for less time when an agent edits a task or picks a model: it no longer copies every task and every past delegation, or reads the stored code changes of other tasks, for each edit.
- Taking over a browser tab from chat: **Fill form** now also works when creating an account. The password goes into the new-password field and its confirmation; password-change forms are still refused. A login added by a password manager no longer blocks a page that asks only for the password.
- Taking over a browser tab no longer fails with "another Cretli session" when the agent opened it while no Cretli window was attached, for example right after a server restart. The tab then belongs to the person who took it over.
- Shorter server pauses with many chats and notifications: browser tools, chat history and other single-chat requests no longer copy and re-index the whole chat list, and publishing or reading a notification no longer re-processes every retained old one.
- The server no longer freezes for a second or two every few minutes because of its own diagnostics: short pauses are profiled only with `CRETLI_STALL_EARLY_PROFILE=1`.
- The first seconds after a server start no longer freeze for several seconds while the delegation history loads; it is now read in short slices.
- Chat widgets show their content sooner while other agents are working: a change elsewhere no longer discards the data that arrived with the card. Switching chats no longer checks every MCP server separately, which could hold up the whole server for seconds.
- Built-in Browser: pages that answer with a redirect, such as Google sign-in, no longer fail with "400 malformed request". After a redirect Cretli sent the text `null` as the body of a GET request; a POST that a redirect turns into GET no longer carries its body either.
- Built-in Browser: the main page of a public HTTPS site is now loaded by Chromium itself instead of being replayed by Cretli, so sites such as Google sign-up no longer answer later calls with 401. Every redirect is still checked against the URL policy before it is sent; a redirect from another site to Cretli's own address is blocked.
- **Open task** in a chat opens only the task. The sidebar no longer slides out with it, and closing the task returns to the chat.
- The server no longer stalls every five minutes to add up the month's usage cost while usage alerts are off. With a budget set, the sum now takes one read instead of two and no longer copies every event.
- New chat: Create no longer ignores taps when the server is slow. A status check that timed out used to count as "harness not ready" and silently disabled the button; now the chat can be created and the server verifies the harness. When Create really is blocked, the button is dimmed and a tap shows the reason.
- The chat action drawer no longer slides up by itself and stays stuck when a chat scrolls to a card, for example a Cretli Admin consent.
- Scheduled wake-ups (`check_schedule`) now wake a chat that was not used since the last server restart; before, such a wake-up waited and expired. Automatic resume after a usage limit resets had the same fault and is fixed too. Automatic archiving skips chats that a wake-up still has to reach.
- Reloading Cretli or opening a link to one of its views (for example `/chat`) while an agent controls the desktop shows the app again, with its model icons, instead of a raw `desktop-agent-active` JSON response.
- Remote desktop on Plasma with two or more monitors no longer ends at the first click or key after the computer was idle. Cretli now ends the idle dimming before it starts the sharing.
- Phone app: unlocking the computer no longer opens the fingerprint step on a phone that is not paired with Cretli Admin. The first time the card offers both the app and the browser; later it opens the method you chose.
- Desktop access on a locked screen takes fewer steps: after **Allow** the Cretli Admin signing step opens by itself, and the chat continues on its own after the signature. The agent can also step aside with `desktop_pause` to use another tool, without a new card and a new unlock.
- Text dictated with the browser or server transcription is saved as a draft, so a page reload no longer loses it. The **Dictated** chip comes back with the draft.
- A Claude chat shows a notice when a safety filter stops the picked model and an older one answers instead. The notice stays in the history even if the chat was closed, and the chat then shows the model it really runs on; pick the original model again to switch back.
- Optional Gradle script `scripts/cretli-test-temp.init.gradle` keeps temporary files of Android unit tests on disk when `/tmp` lives in RAM.
- When the computer is short of memory, a Claude chat waits up to a minute and tries again, like Codex, and then explains the problem instead of showing the raw start command.
- Starting a todo that changed in the meantime reports an edit conflict instead of a save error.
- Project Scout recognises a folder without a Git repository on a computer with a non-English system language.
- Cost estimates use the current list prices of Claude Opus 5.5 and 5.6 and Sonnet 5, 5.5 and 5.6, including the lower cache-read price.
- Chat widgets now appear directly in the conversation even if the agent omits the marker. Older decision and todo cards can recover a single missing sequence of up to four characters when exactly one widget matches in the same chat.

- Closing a Codex turn ends standard input and waits up to 5 seconds after `SIGTERM` before sending `SIGKILL`, giving `codex app-server` time to exit cleanly instead of force-killing it after 1 second. The MCP process-growth self-check no longer raises false alarms when `codex` or `claude` CLI process trees start while the live owner count is unchanged.
- The chat list response cache now works on the SQLite chat store, so an unchanged sidebar list is no longer rebuilt for every request without `If-None-Match`.
- Chat settings show the **Saved** and **Decisions** tabs again, with the star on messages and saved messages attached to the draft.
- The **Listening** bar no longer covers the sidebar footer, so car mode and the other footer buttons stay reachable while you dictate.
- **Full screen** of an app widget in chat covers the whole page instead of only the chat area, and its questions open above it.
- The server spends much less time on run recovery lookups when the recovery history is large, so requests such as the chat list no longer stall as long.
- The confirmation for permanent Android device access opens over the whole page instead of inside the scrolled chat, where its text and buttons could be cut off. The same applies to the questions of an app widget about opening a link and full screen.
- AI quick replies from a slower model (for example a local Ollama model that still has to load) no longer fail with **Could not load suggestions** after 10 seconds.
- Chat titles are generated again when **Codex** or **Claude** on a subscription is the title provider and titles share the quick-reply analysis: the title now gets its own call. Claude chats signed in with an account profile are titled through that profile.
- Desktop: after switching the monitor, clicks wait for the first picture of the new one instead of landing on a screen that is not shown yet.
- Desktop: the full-screen tools no longer run off a narrow phone screen.
- Archiving or deleting the open chat always opens the next chat in the sidebar tree (the one above for the last row), also after **Check and archive** and when its workspace is collapsed. Before, it could open an old, unrelated chat.
- Desktop: **Full screen** also works in browsers without the Fullscreen API, where the button was missing.
- Claude and Codex runs started from an open chat, from the queue or after a finished background task are counted on the account of the chat. Before, their plan limits could be stored for the computer's own login and hide its weekly usage.

- When automatic quick replies hit a rate limit or a provider outage, unnamed chats can still receive a title from the separately selected HTTP title provider.

- Agents can show a chat card that lists the usage-limit lockouts of a harness with an **Unlock** button; unlocking still takes your click.
- An exhausted Antigravity quota locks only the models of that pool (Gemini, or Claude and GPT) instead of the whole harness.
- New skills for agents: `cretli-todo` (todo tools, statuses, tree and plan gate), `cretli-watcher` (one autopilot cycle, split out of `cretli-multi-harness`), `cretli-diagnostics` (when Cretli itself fails) and `cretli-widgets` (building a chat widget). They are shared with your other projects like the existing skills.
- `npm run skills:check` verifies that skill references resolve, that named MCP tools and example arguments exist, and that the UI component catalogue is complete.

### Changed

- Several skills are shorter at the start and load detail only for the step that needs it: `cretli-multi-harness`, `cretli-integrate` and `cretli-ui` were split into references. `cretli-todo-refine-loop` now reuses the shared delegation steps; its entry grew from 8177 to 9085 characters. Existing skill names are unchanged. A one-off delegation to a named model now reads less than half as much instruction text. The skill catalogue itself, which every prompt carries, grew from 2068 to 2876 characters (about 39%) because of the four new entries.
- The integration agent commits only task files without local changes and stops when such a file holds someone else's work or a merge is in progress. Newer commits on the same lines are still merged three-way, and an ambiguous conflict is left uncommitted and reported.
- Skill instructions were brought in line with the server: delegation states, Watcher cycle variants, plan and code review, integration safety rules, browser debugger and tabs, and the release checks.

### Fixed

- `cretli-apps` and `cretli-chrome-ext` no longer link to documentation files that other projects do not have.
- Agents now know the archive card: they can propose archiving a chat that is finished or taken over by another chat, instead of only saying so in text. Archiving still takes your click.
- Running out of memory in a build or emulator started from Cretli no longer stops the whole systemd service (`OOMPolicy=continue` in the autostart unit; existing units need the line added, see `docs/server-diagnostics.md`).
- Idle Gradle daemons started from Cretli exit after 5 minutes instead of holding several GB for 3 hours.
- The server no longer keeps every response loaded by a page in the built-in Browser in memory until that Browser session closes.
- Android emulators started by Cretli no longer crash when a Compose app draws: they use the `swangle` renderer instead of `swiftshader_indirect`. Continuous scrolling uses more CPU than before (about 12 cores instead of 7 in our test).

## [0.8.0] - 2026-12-18

### Added

- **Linux firewall for exposed ports:** with the optional `cretli-fw` helper (`scripts/linux-firewall/install.sh`), Cretli opens and closes ufw rules for exposed apps. An enabled ufw is now detected without root (it was previously reported as no firewall).
- Upload keys of all Android apps in the Google Play import folder can be imported at once. A chat card shows each app with its matched project folder and key fingerprint, and one click approves them all.
- Experimental Linux KDE Wayland desktop preview using portal capture, PipeWire
  JPEG frames, input control, and consent-token rotation.
- Linux desktop preview supports hardware H.264 (NVENC, VA-API or x264): the
  portal helper feeds raw frames to ffmpeg over a private socket.
- Experimental durable outbox for chat messages and new chats, off unless the browser flag
  `cretli-chat-outbox-send` is set: a message or a new chat appears at once, is stored on the device
  with its attachments, and is delivered exactly under one operation ID after a lost connection or
  reload. Turning the flag off stops new entries but still delivers the stored ones.
- Decision cards can allow several answers: an agent sets `multiple` on `decision_request` when its options are not mutually exclusive, and the card shows checkboxes with a "Confirm selected" button. The agent receives every chosen option.
- A question an agent asks on a decision card can be dropped without an answer ("Drop question", with the usual undo window). The agent gets no message and treats the question as unanswered.
- A chat can request a one-time task start in another registered project. The inline decision card lets you search by title, choose a task and confirm the start.
- When a provider reaches a usage limit or the model becomes unavailable, the chat offers to continue on another harness with access to the original conversation.
- Pending decisions of a chat are pinned above the conversation once their card has been scrolled past, and can be answered in a dialog without leaving the chat.
- The send countdown bar (decision cards, card deck, car mode) has a "Send now" button next to "Undo".

### Changed

- Queued prompts in a chat have their actions (steer, send now, reorder, edit, hold, remove) in a footer under the message. The queue label no longer breaks into two lines on a phone, and the yellow bar on the left is gone.

### Fixed

- Cretli Chrome 0.2.26 finds controls and text in deeply nested dialogs and waits for the page to render after resuming a background tab. Screenshot shortcuts and popup clicks stay tied to the originating tab when window focus changes.

- Sending a message to an archived chat now rechecks the sender before restoring the destination chat.
- Cretli Chrome extension 0.2.25: with advanced access enabled, an agent tab that runs in the background or in a covered window is made to render, so dialogs that are built on animation frames (for example in Play Console) can be read and clicked, and tab recordings no longer come out empty.
- A prompt no longer appears twice when the phone app restarts the chat page after being closed in the background: the replayed start of the turn is matched to the cached copy of the prompt.
- An agent answer (for example one with a decision card) no longer appears a second time below the token usage tile after the phone app restarts the chat page: the local copy of the chat now remembers which live events it already holds.

## [0.7.0] - 2026-12-16

### Highlights

- Review decisions, choose suggested actions and follow Todo progress directly in chat.
- Browse tasks across projects with a shared list cache and faster loading for large workspaces.
- Run Android tests on a pool of devices and manage Google Play internal releases through approval cards.
- Reuse approved HTTPS sites in the built-in browser and the Chrome extension. Revoked permissions take effect on the next request.
- Reconnecting a chat no longer duplicates a sent prompt when its start event is replayed.
- DeepSeek web fetch validates and pins destination addresses on each request. Heap diagnostics exclude credential profile directories.

### Added

- A phone registered in another project now raises a registration card in the chat when an Android tool needs it: approving it does the same as “Use in this project too” in Devices, then the tool call continues.
- Suggested action chips in the chat drawer can now run the operation: **Archive chat** archives the chat after the usual confirmation, the new **Restart the server** action opens the restart dialog (it lists the chats a restart would interrupt), and **Integrate the todo** opens the agent picker for the todo linked to the chat (smart merge, or verify when the change is already in the branch). Neither sends a message. The previous "verify first" archive request is still available as a mode.
- Todo-card actions are included once in the next agent turn as a short, validated context note without changing the user's displayed message.
- A decision answer in chat is now a localized card with a verdict badge and the subject of the decision (upload, domain access, Google Play result) instead of a raw English line.

- A todo card in chat that waits for integration now has a **Confirm integration** / **Confirm with commit** button. It answers the same decision card as the Decisions panel, so you no longer have to open the panel or ask the agent in text.

- Google Play releases from chat: agents propose build/upload, publish, draft publish and reconcile steps (`play_status`, `play_request`, `play_wait`), and each runs only after the owner approves its card. The answer and result are posted back to the chat, so no follow-up message is needed; approving a card also posts a note right away, before the build or upload finishes.

- Chrome extension upload accepts any file type (up to 32 MiB). Files other than images and Android packages need your approval on a chat card, and answering an upload or domain card resumes the chat.

- Sidebar "All chats" list sorted by date: each day ends with a folded "Archived (n)" row; its chats load when unfolded.

### Fixed

- A prompt sent from the phone no longer shows up again, with a new time, every time the chat reconnects after the app was in the background: a replayed start of a turn the chat already shows is now recognised by its request id.
- Google Play releases now also check modules attached with `projectDir` from outside the build folder: their repository must be clean and, for auto-approval, trusted. A library repository without `gradlew` can be added to the trusted folders.

- `chat_send` to an archived chat no longer fails: the confirmation card offers **Restore and send**, and the chat is restored from the archive only when you confirm.

- A trusted build folder can be proposed for another of your projects from any chat; the card prints the project and the folder, and nothing is stored before you approve it.

- An agent can now propose a trusted build folder: a chat card shows the path and the folder is added only after you approve it.

- A Google Play card that appears although auto-approval is on now says that the build folder is not trusted and where to add it.

- Starting a todo from a card or the chat widget is faster: the agent picker opens immediately instead of waiting for the workspace lookup, the card shows "Creating the chat…" the moment you confirm, the worktree start answers in the same request when preparation is quick (otherwise it polls every 0.6 s instead of 2 s), and a rendering problem after the chat was created is no longer reported as a network error.

- A pending integration card that recommended smart merge is replaced once the worktree blocker goes away, even when the todo itself did not change, so the confirm button appears on the todo card in chat.

- Confirming an integration is no longer refused with `worktree_changes_not_integrated` only because newer commits changed other parts of the same file; the server now checks with a three-way merge whether the task's change is already in `HEAD`.

- Stopping the server from outside (`systemctl stop`/`restart`, supervisor stop, a signal) now interrupts working Claude and Codex chats the same way as an in-app restart, instead of failing them with exit code 143. They resume only if the server is back within 10 minutes.

- The chat action drawer (quick replies, archive, delete) no longer stays half open when the message under your finger is re-rendered during a drag.

- A decision card in chat no longer drops the first answer on a control card: it opens the details and says so on the first click, instead of counting down and then being refused by the server.

- A todo card in chat no longer offers a start the server would refuse: it names what the task waits for (an earlier task, a plan approval, a running task on the same files or a manual block) and disables the start buttons. The start error names the same cause.

- A rejected Google Play call now logs Google's own error message and reason, and a failed release preparation keeps it in `play_status` (`release.errorDetail`), instead of only the HTTP status.

- Server restart no longer kills working Claude and Codex chats mid-step. Both drain and fast restarts interrupt them through the harness, record the outcome, and resume each one once after boot; a stop that was not clean says so in the chat. The restart dialog lists working chats and lets you wait, interrupt and resume, or cancel.

- The first Claude chat after a server restart could freeze the server for about a minute while a Node diagnostic report synchronously resolved network peers. Diagnostic reports now omit network details before Claude executable detection and from early server boot.

- Resume diagnostics now timestamp slow recovery, chat-start, context-manifest and Claude session stages. During a long stall, the kernel probe records up to 16 `poll`/`ppoll` descriptors, their event masks and timeout, and available pipe, Unix-socket or IP-socket metadata. It also maps a bounded stack window to executable module names and offsets without recording raw stack values. These measurements can help identify a native wait when JavaScript CPU samples cannot.

- The Connection dialog now shows how long the server has been silent, its last successful answer and the next automatic retry. Reload gives immediate feedback and checks server reachability before navigating; restart progress can be hidden with the button, backdrop or Escape while recovery continues and the header still shows its state.

- Workspace Watcher now retains an active per-todo backoff after worktree preparation fails, even when another todo has a much later backoff deadline. This stops repeated model picks and failure alerts on each tick while other ready todos remain eligible.

- The **Connection** dialog now says what the server is doing (starting, available, answering slowly, stalling, not responding or unreachable) with the response time, instead of staying on “Checking…”. It re-checks while open, an unopened terminal no longer looks like a failure, and the boot failure screen reloads only after two fast health answers.
- Legacy profile migration now pins all chats with one durable `chats.json` rewrite; large context-send manifest snapshots compact in a worker so pruning does not block the server event loop.
- Chat widgets open much faster: a card repainted or scrolled back into view shows its last known state at once and refreshes in the background. Reads now time out and retry, a failed refresh keeps the card, and a card that cannot load has a **Refresh** button.
- Long event-loop stalls now retain periodic CPU samples and loop-block attribution in a durable diagnostics record, including when the daily diagnostics log is full.
- A failed browser request on a closed TLS connection (a `playwright-core` error) no longer restarts the whole server; it is logged and recorded in diagnostics.

### Changed

- The image preview steps through all screenshots of a decision card or images of a message (arrows, arrow keys or swipe), and a tap or click closes it; pinch and double tap still zoom. The decision deck uses the same preview.
- The Agent / Plan / Ask switcher moved into the chat toolbar menu. The toolbar shows it only while a chat is in Plan or Ask mode. Reading answers aloud is switched on from the same menu; the button next to the message field shows only while reading is on. On narrow screens the account badge is reduced to its icon.

### Added

- Devices → Android keeps phones reachable over VPN: a debugging connection switches `adb tcpip` on, stores the TCP port and the phone's LAN and VPN addresses, and **Connect known** falls back to them. A USB phone can be registered with one click. Device settings manage TCPIP and saved addresses per phone, and chats can connect phones with the `android_connect` MCP tool.
- Cretli Chrome extension 0.2.24: file uploads wait up to 4 s for an input that a page creates only after its Upload button is clicked, stream in 1 MiB chunks, and report an internal error with a short cause tag (for example `upload_session_lost`) instead of a bare `E_INTERNAL`.
- Cretli Chrome extension 0.2.23: **Cretli page** in the popup lets the agent open your own Cretli address to read, measure and CPU-profile it. Off by default. Clicks are limited to navigation (menus, tasks, tabs, chats); typing, approvals and every other control are blocked.

### Fixed

- Links to a chat (**Open main chat** / **Open last chat** on a task, the todo card in a chat, **Open executor**, the parent-chat link, notifications and the Watcher dashboard) now open archived chats; before, the previously open chat stayed on screen. A chat that cannot be found is reported instead of failing silently.
- Fixed: **Open main chat** / **Open last chat** on a task could leave the previous chat on screen when the address carried `?chat=` (after switching chats from the header, a notification or a reload): showing the chat panel restored the chat from the address and undid the selection.
- Fixed: the offline shell did not know the `/settings/accounts` address (service worker cache `cretli-v33`).
- Opening a chat from a task (**Open last chat**, the Chats tab of **Edit task**, report links and task starts) now closes the task editor and the overlay sidebar, so the chat is actually visible. A pinned desktop sidebar stays open.
- The task card in a chat now shows **Smart merge into workspace** for a finished task with a live worktree, or **Verify integration** for a finished task without one, so the integration step no longer needs the Todo panel.
- The task menu has **Open main chat**: the orchestrator chat of the task, or of its nearest parent task, falling back to the latest chat.

### Added

- Starting a task (**Run** / execute) now has a **Run in a separate worktree** switch in the start dialog. It defaults to the task's execution mode, else the workspace execution settings; a changed choice is saved on the task tree. A tree with a live worktree keeps it.

- Cretli Chrome extension 0.2.22 adds background Performance/CPU profiling with start/status/stop/cancel and a private DevTools-compatible JSON export. The bounded trace includes main-renderer JavaScript CPU samples and rendering events, supports concurrent agent interaction, and requires the human advanced-feature opt-in plus Diagnostics. Raw traces can contain sensitive URLs, function names and user timing values. Other processes and worker profiles are excluded; same-process execution contexts may appear. Captures stop on revoked access, host changes, disconnect or user stop.
- Cretli Chrome extension 0.2.21: phone/tablet emulation with viewport, device scale, mobile user agent/client hints and touch, plus desktop reset; background console/network/performance sessions; and silent WebM video recordings with start/status/stop/cancel, private file transfer and concurrent agent interaction. Recordings are limited to 120 seconds and 18 MiB, use Chrome's offscreen canvas encoder, and require no external encoder. Chrome 118+ is required. Chrome requires `debugger` to be declared at installation; advanced features stay disabled until a human enables them in the extension popup. `webRequest` remains optional. Sessions belong to one chat and tab, stop on a host change, disconnect, revoked access or user stop, and block automatic extension reload while they are active. Lighthouse audits are outside this change.

- Cretli Chrome extension closure (0.2.16): agent tabs and document references,
  text/wireframe reads, gesture-gated screenshots, blob PDF capture without
  Chrome Downloads, stop/resume and cursor feedback, typing/scroll/wait, and
  owner-enabled console/network/performance diagnostics. Settings now shows the
  reported optional webRequest permission, stopped state, running/feed versions
  and update outcome in Polish and English. The `cretli-chrome-ext` agent skill,
  bridge manual checklist and read → wireframe → blob invoice regression cover
  the combined workflow; diagnostics and downloads keep their existing gates.

- Cretli Chrome extension 0.2.15: optional diagnostics, disabled by default per owner and enabled only by a human in Settings. `chrome_ext_console` captures new console messages/errors, `chrome_ext_network` records bounded request metadata without headers/bodies or URL query/fragment (requires optional `webRequest` granted from the popup), and `chrome_ext_perf` measures buffered LCP, session-window CLS, grouped INP, navigation timing and long tasks. Measurements run for 1–30 seconds in approved agent documents, respect user stop, and audit tool use and setting changes. No debugger/CDP or new permanent install-warning permissions.

- Cretli Chrome extension 0.2.14: three tools for pages that ignore a plain value change or load content later. `chrome_ext_type` (`type_text`, needs `confirm: true` and per-host interact) types up to 2000 characters key by key (keydown, keypress, beforeinput, input, keyup per character, value written through the native setter) plus whitelisted keys (Enter, Tab, Escape, Backspace, arrows), shows the "Wpisuję" cursor first and never types into password fields: those end with the new code `E_FIELD_FORBIDDEN`. `chrome_ext_scroll` (`scroll`, per-host interact) scrolls to an element, by a number of pixels, or to the top or end of the page or of a scroll container, and returns the new position and document height. `chrome_ext_wait` (`wait_for`, approved domain only) waits 1–60 s (default 10 s) for an element or text to appear or disappear, or for the tab to finish navigating, and ends with `E_TIMEOUT` otherwise; the user stop interrupts it. Results never include page text or field values.
- Cretli Chrome extension 0.2.13: you see what the agent is about to do and can stop it. Before a click, fill or file upload a cursor glides to the element (at most 400 ms, no animation with reduced motion), the element gets a green outline and a short label ("Klik", "Wpisuję", "Wysyłam plik"); screenshots never show them. "Zatrzymaj agenta" in the extension popup, in the agent tab's glow badge, or a real Esc key press on the agent tab stops the agent: the running command is cancelled and every later one fails with `E_STOPPED_BY_USER` until you click "Wznów" in the popup. Unlike the kill switch, stop keeps pairing and the connection; `chrome_ext_status` reports `stopped`, and the agent cannot resume itself.
- Cretli Chrome extension 0.2.12: `chrome_ext_click` with `expect_download: true` (and `download_timeout_ms` 1–60 s, default 30 s) captures an invoice a page generates in memory as a `blob:` link (`URL.createObjectURL` + `<a download>`, including FileSaver.js-style detached anchors) and returns it in `files` like `chrome_ext_fetch`: no Chrome download manager, no Save-as dialog, nothing in Downloads, no new Chrome permission. The capture runs only in the agent tab's main frame and lets the download go to Chrome with `E_DOWNLOAD_AMBIGUOUS` when the user interacts with the tab during the command; a click without a blob download ends with `E_TIMEOUT` and `clicked: true`. `http(s)` downloads after a click are not captured yet.
- Cretli Chrome extension 0.2.11: on-demand JPEG screenshots of active agent tabs after a toolbar or shortcut gesture; screenshots are size-limited and saved as private chat media.
- External MCP action cards open a same-origin HTTP(S) page in a separate tab and let a human check completion or cancel. Status checks honor MCP chat availability, automatic-agent and Plan tool policy, require an explicitly safe status tool, and settle only on a structured completion signal.

### Changed

- Settings for AI are reorganised (layout B). The tree now has **AI connections** (overview, plugins, keys, models, permissions, status, accounts), **Model selection**, **Chat**, **Delegations** and **AI statistics**; tab ids and old addresses are unchanged. Labels say what a setting reaches (for example **Models available in chat and delegations**) and the search finds them by Polish and English phrases.
- Provider pages name the harness being configured and its state (ready, missing key, package or data). Browsing them never changes who runs a task.
- The title model has one editor (**Chat → Titles**); other cards show it and link there.
- **Model selection** opens with a read-only overview of where each model is used, with its scope and a link to the one editor that owns the value.
- Leaving a Settings form with unsaved changes (including browser back/forward) now asks **Stay** or **Discard changes**, and reloading the page asks through the browser. One Escape closes only that dialog. Switching the folder or workspace asks too, forms with their own in-card Save button (Watcher policy, API keys) are covered, and putting a value back clears the mark.

- New Git workspaces now default to `executionMode: worktree` with `worktree.dirtyPolicy: head` (non-Git workspaces stay `project` / `block`), so agents no longer work in the main checkout or block on local changes. A legacy watcher row's persisted `project` / `block` default no longer overrides this; an explicit choice (saved in Settings → Execution, or marked in the policy) still wins. The settings view and the Watcher start share one resolver.

- Cretli Chrome extension (0.2.9): adds agent tab tracking and switching without adding the `tabs` permission: `chrome_ext_tabs` (`list_tabs`, max 50 tabs with `truncated` flag when more live agent tabs exist, returning `url: null`, `title: null`, `host_permission: false` when host permission or domain approval is missing), `chrome_ext_focus` (`focus_tab`, activating the agent tab and its window), and `chrome_ext_close` (`close_tab`, requiring `confirm: true`), backed by a session-scoped registry in `chrome.storage.session` (`agent-tabs.js`) that tracks `open_url` tabs plus child tabs opened from them (`openerTabId`), removes closed tabs, never exposes user tabs, and rejects foreign or reused tab ids with `E_NO_TAB`.

- Cretli Chrome extension (0.2.8): new MCP tool `chrome_ext_read` (extension command `page_read`) lets agents read approved pages cheaply without screenshots in either `text` mode (visible Markdown in reading order with headings, lists, tables, and `offset`/`next_offset` pagination up to 60 000 chars) or `wireframe` mode (landmark/block tree with rounded `x`/`y`/`w`/`h` positions, short text ≤ 120 chars, and document-scoped interactive element refs `e<gen>-<n>` carrying an 8-hex per-document generation nonce), with optional `selector` and `viewport_only` filters and a serialized UTF-8 byte budget under the 1 MiB frame limit. Password fields, input/textarea/select/option/optgroup/datalist/contenteditable subtrees, hidden elements and their descendants, scripts, and styles are always omitted. `chrome_ext_fill`, `chrome_ext_click`, and `chrome_ext_elems` now accept `ref` as an alternative to `selector` (mutually exclusive; unknown, cross-document, or post-navigation refs return `E_STALE_REF`), while still requiring per-host `interact`.

- Cretli Chrome extension (0.2.3): local installations (including Chrome on Windows with Cretli in WSL) now connect by default over `ws://localhost:3012/ws-chrome-ext` without self-signed certificate setup. When the main server runs over HTTPS, Cretli starts a loopback-only (`127.0.0.1` / `::1`) plain-HTTP listener on `CRETLI_CHROME_EXT_WS_PORT` (default: main port + 1; `0`/`off` disables) restricted to `/ws-chrome-ext`, minimal `/api/health` (`{"ok":true}`), extension update feed/ZIPs, and a `/` redirect to the main HTTPS UI. Settings → Interface → Browser shows both the local and remote `wss://` extension URLs.

- Plan approval cards describe the affected area, user-facing change and regression risks from a plan Effect block, with file and body hints for older drafts. On-demand Explain reads the masked body and plan and focuses on the change; plan metadata moves to Details. Planner and Scout prompts require the Effect block.

- Wake-ups support durable one-time `at` schedules with fresh todo chat, existing chat resume, or notification actions. MCP list/cancel are workspace scoped; active checks survive store overflow, and Settings shows due times and actions. Uncertain chat starts block instead of replaying.

- Todos support quick, standard and sensitive tracks. The full orchestrator now drafts standard plans without automatic plan review; sensitive and feedback work retain plan refinement and require two code reviews per leaf plus a final root review. Agents cannot lower effective tracks by editing or moving tasks. The todo widget can start a draft-only chat with “Build plan”; approval stays human-only.
- The todo chat widget drives the flow: a stage bar (Todo → Plan → Plan review for sensitive → Approval → Execution x/y → Integration), one primary button for the next step of the track (Build plan, Review plan, Approve, Approve and run, Run, Continue) with the rest under "More", and a Quick / Standard / Sensitive switch on the root. "Approve and run" approves with the revision of the open plan text and then starts the orchestrator once. After a plan review hits its round limit or repeats the same findings, the card offers "One more round" (the refine start lifts the stop with `resumeRounds`) and "Approve anyway". Subtasks in the tree have no action buttons. Each approval or start shows its result on the card and leaves a one-line `meta/todoWidgetAction` note in the chat that the agent sees in its history.

- Fixed: the New chat dialog no longer ignores "Create" when the server is down or slow: failures, timeouts and a blocked button now show a persistent inline error and keep the typed message.
- Fixed: an integration decision card for a `done` todo whose changes still sit in its worktree no longer recommends "Confirm integration" (which the server refuses); it offers and recommends "Smart merge", which starts the merge chat with the harness and model of the todo's chat. After a merge that did not carry the worktree commits over, the card offers "Confirm through <commit>" instead of a second merge. Already open cards are replaced on the next refresh.
- Fixed: an integration decision card for a todo that is not `done` yet (open leaves, unmerged worktree) now recommends "Reject integration" instead of "Confirm integration", which the server would refuse.
- Fixed: a refused integration confirm on a decision card (`target_commit_not_on_branch`, `worktree_changes_not_integrated`) now explains that the worktree must be integrated first instead of showing a raw error code.
- Fixed: one-click "Confirm integration" (card, widget or `proof.simple`) no longer attests a todo whose live worktree still holds uncommitted changes that are not on the branch; it refuses with `worktree_changes_not_integrated` and names the files, so integrate the worktree first. A Git timeout or crash during the check now reports `git_unavailable` (retry) instead of the misleading `target_commit_not_on_branch`.
- Fixed: todo and decision widget markers copied from another chat (for example a Watcher report) now render when their referenced items belong to the receiving chat's workspace, instead of showing `widget_not_found`. Consent widgets remain tied to their original chat.
- Fixed: expanding a workspace archive now includes chats stored with only a workspace folder, so its count no longer opens an empty list.

- Settings → Network follows the design system more closely: the autostart and supervisor cards show only on the Status tab, the autostart card has the same title-and-Refresh header as the other cards, the policy fields sit in pairs (port range, exposure time) instead of leaving one alone on a row, field captions name their controls for screen readers, the first diagnostics group no longer draws a second top line, and the section title is "LAN access" (headings stay at 1–3 words).
- Settings → Network: the Windows helper card shows whether the installed helper scripts match this Cretli version ("Up to date" / "Outdated", with a reinstall hint) instead of the protocol version, which is always v1. An install already waiting for the UAC prompt (started from another tab, a chat card or before a reload) is shown with its progress in every view instead of only "Another install is already running".
- Chat widgets: the `settings` widget has a second section, Workspace Watcher (`section: "watcher"`): an agent can show the chat workspace's Watcher in the chat, and you switch its mode (off, observe, autopilot), pause or resume it, open its orchestrator chats or read the "Why?" decision log from the card. The card always targets the workspace of the chat that shows it, not the workspace selected in the header. `widget_show` only reads the Watcher state for its text summary.
- Chat widgets: new `settings` type embeds a Settings section in the chat, so an agent can show it and you finish the step there. The first section is Settings → Network (`section: "connection-network"`, tabs `status`, `exposures`, `diagnostics`, `policy`): reinstall the Windows helper, close an exposure or change the exposure policy from the chat card, with the same confirm dialog and UAC warning as the Settings page, plus an "Open in Settings" button. `widget_show` only reads (cached network report and exposure list) for its text summary and refuses unknown sections.
- Settings → MCP: better server management. **Availability**: pick "All of Cretli" or "Selected workspaces" with a checklist of registered workspaces, so a server can be limited to several workspaces and edited without losing that list (ids of removed workspaces stay listed as "not registered"); saving with no workspace selected asks for a second click, because the server would then be available nowhere. Each card shows "Available in: N of M workspaces" and opens a workspace × harness matrix with the reason a cell is off (server disabled, outside the scope, harness not selected, automatic agents not allowed, operator run), computed by the same rules chats use; "Check an open chat" also says whether that chat's tool list already has the server or needs a reconnect. **Usage history**: each card shows when the server was last used, the number of calls, failures and the median duration; the history panel filters by tool, workspace, chat, outcome and period, shows per-tool counters and links each call to its chat. The access log now also records the workspace (still no arguments or results); `GET /api/mcp/access-log` accepts `tool`, `chatId`, `workspace`, `outcome`, `since`, `until`, and the new `GET /api/mcp/access-log/summary` returns per-server and per-tool counters. **Logs**: a new Logs panel per server shows the stdio process's stderr and connection events (connect with timing and pid, connect or authorization failures, exit status, configuration changes, catalog refreshes) with a one-line diagnosis, level filter, search, live tail and quick Test / Refresh. Secrets, tokens and OAuth codes are masked before a line is stored; stderr is clipped and rate-limited; logs keep 500 lines in memory and two 1 MB files per server (`GET /api/mcp/servers/:id/logs`). Consuming stderr also stops a chatty stdio server from blocking on a full pipe. Details in docs/mcp/SETUP.md.
- Secrets outside the chat: the new builtin MCP tool `secret_request { name, label, validate? }` shows a masked card in the chat (server-only `secret_request` widget). The value the human types goes through a side channel (`POST /api/chat-widgets/:instanceId/secret`, UI session plus a one-time per-card token) straight to `data/secrets/<name>` (atomic write, mode 600) and never back to the model: the tool result and the card only show `{ stored, name, length, fingerprint }` (8-character SHA-256 prefix). Names are plain file names (`^[a-z0-9][a-z0-9._-]{0,63}$`); an existing file is replaced only when the human ticks Replace; Cancel and the 10-minute timeout write nothing. The secret lives on disk, so an agent with file access to the data directory can still read it (docs/chat-widgets.md).

- Decision cards: an "Explain" button in the Decisions panel and in the `decision` chat widget. It first says whether the card is still current, checked without AI against its related tasks (deleted, done, status or integration changed since the card was created, plan or text changed, blocker cleared). With "AI explanations" on, it then adds a short AI opinion in four sections: where the decision comes from, what it is about, what each option does and whether it is still current. The explanation uses the same HTTP-only provider as chat titles (never a CLI or subscription agent), masks secrets in the card and chat text it sends, is generated only on click and cached per card revision, and never changes the card, its recommendation or its options. The "AI explanations" checkbox at the top of the Decisions panel is on by default when a title provider is configured; off shows only the freshness check. New endpoints: `POST /api/decisions/:id/explain`, `GET`/`PUT /api/decisions/explain/settings`.
- Todos can hold reference images. In the task editor, paste a screenshot, drop images on the "Images" area or pick files (on a phone this opens the camera or gallery); thumbnails open in a large preview, and each image can be deleted after a confirmation. Up to 10 images per task, PNG, JPEG or WebP, 8 MB each; larger pictures are scaled down without changing their format. Images are stored outside the repository in `data/todo-attachments/` and are deleted together with the task. Agents implementing, fixing or reviewing the task get the image paths in their instructions, and the MCP tools follow suit: `todo_show` lists `attachments` (with `path` and `url`), `todo_create` accepts `attachments_add` (a file path inside the workspace or `data/uploads`, or base64), and `todo_update` accepts `patch.attachments_add` and `patch.attachments_remove`.
- AI quick replies can now propose actions built on what the workspace offers, not only on the conversation. Turn on "Suggest actions based on the workspace" in Settings → Quick replies → AI suggestions (off by default) and pick the types: run a skill, open a skill, update the docs, update a skill, save as a todo. A click never runs anything by itself: "run a skill" inserts `@<skill> …` into the draft and picks the skill the same way the skills popup does, so the next send activates it; "open a skill" opens the workspace skill's `SKILL.md` in the Files panel without sending a message; the other types insert a request (update a file in `docs/` or `CHANGELOG.md`, update a workspace skill, save the work left for later with `todo_create`). Action chips never send, even with "Send immediately" on. Each type has its own icon, and the tooltip names the type, its target and the reason. In automatic mode actions appear only when the last run points at them: front-end edits suggest the `cretli-ui` / `cretli-browser` skills, code changed without docs or the changelog suggests a docs update, an edited skill suggests opening it, and work the agent left for later suggests a todo. The model sees the edited paths of the last run and, unless you turn it off, the chat's skill catalog (workspace skills first, at most 25 entries and 1500 characters) from the same registry as the skills popup. The server rejects an action with an unknown skill, a path that is absolute, uses `..`, points into `data/` or at an `.env` file, or an `open_skill` whose `SKILL.md` does not exist; a valid action carries the skill's registry `skillId`. New `chatQuickReplies.aiSuggestions.actions` setting (`enabled`, `types`, `includeSkillCatalog`); API items of mode `action` carry `action` (`type`, `skill`, `skillId`, `path`) and `meta` adds `actionTypes` and `changes` when actions are on.
- Cretli Chrome extension bridge hardening: malformed pairing or auth frames (arrays, non-string fields) now close the socket with `4403` instead of reaching the store; a malformed command result fails only that command with `E_INTERNAL` and keeps the extension connected; a command whose consent check finished after the extension disconnected, was replaced or was switched off is no longer sent and ends with `E_DISCONNECTED` or `E_KILLED`; and `/ws-chrome-ext` now gets the same ping/pong keepalive as other WebSocket paths, so a half-open extension shows as disconnected. The docs list the wire command names (`open_url`, `list_documents`, `download`) next to the MCP tool names.
- AI quick replies can be configured in Settings → Quick replies, in the new "AI suggestions" card. Layout: two rows (AI above your fixed replies, the default), one row (fixed replies first, AI suggestions at its end) or fixed replies only (no AI row and no suggestion requests). Kinds: automatic (as before) or your own choice of answer, next step, verify, idea and question. Number of suggestions: 2 to 6 (default 4). Form: a short reply, or a full message behind a short label (up to 500 characters). Tone: neutral, concise, or like your own replies (learns from chat history; the former "learn from my replies" option). Context: the last assistant message, the recent conversation (default), or the recent conversation plus the chat's saved summaries (no summary is generated for this). Your own instructions (up to 500 characters) go to the model as a separate "User preferences" section; the conversation is still treated as untrusted data. A workspace selected in the scope list can override the kinds and the instructions. Changing these settings produces new suggestions instead of cached ones. Settings saved before this change keep working exactly as before. New `chatQuickReplies.aiSuggestions` fields: `layout`, `modes`, `count`, `form`, `tone`, `context`, `customInstructions`, `workspaceAi`.
- AI quick replies now come in kinds: answer, next step, verify (diff, tests, review), idea and clarifying question. Which kinds you get is chosen automatically from the chat itself, without extra model calls: if the agent's last message asks a question or lists options you get answers and a clarifying question; after file edits you get checks and next steps; otherwise next steps and ideas; a chat linked to a todo also gets a next step. Each chip shows an icon for its kind and a short label, and clicking it inserts the full reply. Hover a chip (or press and hold it on a phone) to see "Why this suggestion?": the kind, a short reason such as "agent asks about a restart", and the model that suggested it. `GET /api/chats/:id/quick-replies` now also returns `items` (`mode`, `label`, `text`, `basis`) and `meta` (`modes`, `signals`, `provider`, `model`); `suggestions` stays as before.

- Quick replies in the chat drawer no longer jump while AI suggestions load. AI suggestions now have their own row (marked with the sparkle icon) above your fixed replies, and the fixed replies keep their order and their place on the screen. While suggestions load, the AI row shows three placeholders. When there are none, or loading failed, it shows a short note ("No suggestions") and keeps its space until you close the drawer, so the chat above it does not move either. Suggestions saved earlier for the chat appear at once and are replaced when new ones arrive. A refresh button in the AI row asks for new suggestions without closing the drawer. It is disabled while a request runs. With AI suggestions turned off, the AI row does not appear.

- Fixed: in a workspace with several Git repositories (a `.code-workspace` file), `todo_integration confirm` could only verify commits in the repository of the folder the todo is stored in. `confirm` now takes `repo_folder` (absolute path or workspace folder name; only folders of the caller's workspace are accepted) so `proof.simple`, `proof.commit` and an explicit proof are verified in that repository, and `proofs: [{ repo_folder, ... }]` (up to 8) for work spanning several repositories, all verified before anything is written. The repository (folder label, relative path, name, short id) is stored in the evidence and shown in `todo_show`, `todo_list`, the REST todo detail and the Todo card; refusals name the repository. Two independent repositories on `main` no longer count as one integration target for a parent. The bulk form and `operator_todo_integrated` (`repo_folder`, `proofs: [{ repo_folder, commit }]`) accept it too.
- Fixed: automatic integration refused correct leaves with `typecheck_regression` once `docs/typecheck-baseline.json` fell behind HEAD (type errors that landed without a rebaseline were blamed on every leaf). The gate now runs the type check on HEAD and on the candidate in parallel and compares those counts; the committed baseline file is only a fallback when HEAD cannot be measured. A leaf that adds type errors outside its own files is still refused.
- Chat todo widget: an open plan now shows as formatted Markdown (headings, lists, code, tables) with a "Show source" switch back to the raw text, chosen per todo; HTML in the plan is still escaped. Fixed: on a phone the plan could not be scrolled when the chat sat at the bottom, because the pull-up gesture for the chat actions took the swipe. A swipe that starts inside a scrollable element in the chat now scrolls that element.
- The Todo filter "Unconfirmed / not integrated" now lists only todos that really still wait for integration. A finished todo whose follow-up todo (`source_todo_id`, for example the Watcher leaf that implemented a feedback report) is integrated now reads as integrated via that follow-up (`integratedVia` in the integration summary, `via=` in `todo_show`); with several follow-ups, every one that carries code must be integrated. Containers are no longer listed as unconfirmed on their own, since their children are, and a container whose leaves all have no code changes reads `no_code_changes`. Fixed: `todo_integration` `no_code` answered `not_done` for a done todo that sits under an ancestor whose tree worktree is still open; it, and an explicit `confirm` proof, now apply to the todo itself. The one-click `proof.simple` still checks the open tree worktree and its refusal now names that ancestor. New bulk form: `todo_integration` and `operator_todo_integrated` accept `todo_ids` (up to 50) with `no_code` or `confirm` and one shared reason or proof, and report the result per id.
- Review settings can be changed from chat when you ask for it. Two new MCP tools: `deleg_settings` reads Settings → Delegations of the chat's workspace (values, where each comes from, and a revision), and `deleg_settings_set` switches the plan or code reviewer selection between automatic and a fixed pair and sets one or two reviewers per round. Nothing else can be changed this way: code review, the review sandbox and the rule that the author never reviews its own work stay in force. A change needs the current revision, so two writers cannot overwrite each other, and each change is recorded with the chat that made it. The tool is refused in Plan mode, in Watcher cycles and in every delegated chat, including reviewers. The Settings page uses the same check when it sends a revision. `deleg_settings` also reports the address of Cretli's own interface and whether the built-in Browser may open it; only you can allow that in Settings → App → Browser.
- `model_pick` now explains why a review has no reviewer: the fixed pair is unavailable (or one member was already replaced by another model), every available model is an author of the work (a settings change will not help), or a review that asks for different harnesses has too few. Which reviewer is picked does not change.

- Decisions in chat: when work is blocked on a human decision, agents now show the card in the chat as a live `decision` widget instead of only describing it. The `widget_show` and `decision_request` descriptions, the project rules and the Watcher cycle prompt (a `blocked` / `needs_human` report ends with the card widget in the cycle chat) say so. `todo_show` returns `pending_decision` (`id`, `title`, `recommended`, `createdByChatId`) for a leaf held by an open decision card, and the Watcher "Why?" rejections name the same card; the field disappears once the card is resolved. Decision options now look and work the same in the Decisions panel, the `decision` widget and the consent cards: the recommended option is highlighted with a "Recommended" label, effect and continuation sit under each label, "Another answer…" is an expandable field on the card, a decided card shows the chosen option and who resolved it, and on a narrow screen the options stack in one column without horizontal scrolling.
- Decisions page polish: a card uses one type scale (the description no longer renders larger than the title on a phone), the project name sits in the header row, the recommendation is a highlighted block, "Another answer…" is an expandable option tile with its own Send button, and Details / Explain use the standard buttons. A card description written as markdown sections is shown as labelled blocks instead of raw `##` lines. The swipe deck uses the same options list, "Another answer…" field, collapsible details and buttons as the list. Opened card details are grouped into source, related items (typed rows with in-app links), continuation, history and evidence; evidence entries show their kind, reference and note instead of raw JSON, in the list, the deck and the backlog review alike.
- Decision card context headings in `summary` are now English (`## What it is`, `## What was done`, `## What remains`, `## Risk`), matching the English section text; the UI translates them. Cards stored with the earlier Polish headings still parse.

- Port exposure on WSL2 now notices when the Windows network is Public. Cretli's firewall rules cover the Private and Domain profiles only, so on a Public network phones and other devices were refused while Cretli showed the port as active and reachable (its own check starts on the same machine, which the firewall does not filter). The network report now includes `lanProfile` (the category of the network that owns the LAN address). Settings → Network shows a "The Windows network is Public" finding with a command that switches it to Private. `port_expose` and `port_status` then return no LAN link and answer `lanReason: "lan-profile-public"` with `lanFixCommand`, also for forwarding rules made outside Cretli. Cretli never widens its own rules to Public. An exposure whose LAN address refuses connections gets a "LAN devices cannot connect" badge in Settings → Network.
- Network diagnostics no longer report a forwarding rule as having "no app behind it" when the app listens on all addresses through a dual-stack socket (`*:<port>` in `ss`); such a listener also counts for the "not reachable from the LAN" finding.
- A port exposure whose rule cannot be removed is no longer retried every 30 seconds forever. After a failed close, the next automatic attempt waits 30 s, then 1, 2, 4 minutes and so on, up to 30 minutes. After five failures in a row you get one notification that the port may still be open to the LAN. A close you or an agent request runs at once, and a successful close ends the streak.
- Windows network helper (`cretli-netd`; reinstall it in Settings → Network to apply): `wsl.exe` sometimes stalls when started by the helper, which made exposures fail with `wsl_unavailable`. It is now tried twice. When both attempts fail, the helper keeps the WSL address its rules already use, but only while that address lies in the subnet of the Windows WSL adapter. An unexpected error still answers `internal`, and the helper's audit log now records its cause.
- Port exposure on WSL2 no longer reports a dead LAN link as working. A port in a range Windows reserved for Hyper-V/WinNAT is refused up front with the new code `port-reserved-windows` and a suggested free port. Before, the portproxy rule was written, the exposure showed as active, and the phone got a connection refusal. After an exposure becomes active, Cretli also connects to the LAN address itself, again on every reconcile pass and on every `port_status`. If the connection is refused, `port_expose` and `port_status` return no `lanUrl` and report `lanReason: "lan-unreachable"` with the next step. Both tools now also say in how many minutes the exposure expires.

- New chat dialog: an optional first message with attachments (attach button, or paste an image) and an "Open chat" switch. With the switch off the chat is created in the background: it appears in the sidebar, its first turn starts server-side (`POST /api/chats` accepts `initialMessage` / `initialDisplayText` and returns `initialRun`), and you stay where you were. With the switch on, the chat opens and the message is sent from its pane as usual. The switch position is remembered; Ctrl+Enter in the message field creates the chat.

- Automatic and server-built chat starts no longer paste their full start prompt into the transcript. The harness still receives the whole prompt, but the chat shows one line, for example `Workspace Scout scan: General (scout-general@4) · 12 files in scope · max 10 findings · scan 446582a3` or `Workspace Watcher cycle · todo: <title> · cycle abcd1234`. This covers Scout scans, Watcher cycles, the MCP `todo_start` orchestrator run, wakeup starts (the brief is shown), operator plan reviews and tree integrations, and the Todo panel starts (start, full, refine, integration, batch integration). The routes return the label as `initialDisplayText` next to `initialPrompt`. As a side effect the Scout submit token and the batch-integration token no longer appear in the transcript. The Scout prompt itself is about 12% shorter: the in-scope file list is no longer repeated as an inline signal block, the submit token appears only in the ready-made `scout_findings` call, and the read-only contract is one sentence.

- New chat opens without waiting for model checks. The last confirmed harness readiness and model catalogs are kept in the browser (localStorage), so after a reload the modal shows the known models at once and refreshes them in the background. A harness confirmed ready within the last 5 minutes is not checked again on open; `POST /api/chats` still verifies it when the chat is created. Only positive results are stored (a failure is always rechecked), entries expire after 24 hours, and changing a harness' credentials or models in Settings drops its entry.

- Billing pages: the Keys tab of Claude, Codex, Antigravity, OpenRouter and DeepSeek ends with a "Billing pages" card. It links to the provider pages for plan usage, invoices, API credit, credit grants and API cost (claude.ai, the Claude Console, ChatGPT/Codex, the OpenAI Platform, Google One, the Google Developer Program, AI Studio). The same links appear under each subscription in Settings → Usage → Billing, for manual checks.
- Fixed: the drop-down lists in the Billing dialogs (wallet, transaction type, subscription fields, Admin API wallet link) were empty, because the options were passed in a form the select component ignores. The Admin API dialog now also says when a saved key has no wallet linked, since such a key is never used.
- Subscription payment reminders: when a plan renewal is still not confirmed 3 days after its due date (for example a declined card), or a plan is marked past due, Cretli sends one warning. Renewals from before this check was turned on are not reported.
- Admin API key expiry: the Admin API costs dialog takes the key's expiry date. Cretli warns 14 days and 3 days before, and on the day.
- Admin API costs are more accurate: both providers report whole days only, so the day of the balance reading now counts only in proportion to the time after the reading. Such an amount is marked with "~".
- Plan credit reminders: a few days after a plan renews, Cretli reminds you when the API credit the plan includes for that cycle is not in its wallet yet. For Google AI Pro/Ultra this catches a Developer Program credit that still has to be applied to a billing account by hand. For other providers it reminds you to record the grant.
- Grant expiry alerts: when prepaid API credit has 7 or 2 days left and a meaningful part of it remains, Cretli sends one warning notification and push per grant and stage.
- Admin API cost sync: with an Anthropic or OpenAI Admin API key linked to a wallet (Billing → "Admin API costs", or `ANTHROPIC_ADMIN_KEY` / `OPENAI_ADMIN_KEY`), Cretli fetches the organisation cost since the latest balance reading every hour, and the billing summary shows the projected balance.
- One-shot AI calls (chat titles, quick-reply suggestions, chat assessment, history summaries) through OpenRouter, the OpenAI/Gemini/Anthropic API keys and Codex API mode are recorded in the usage ledger with their provider and a feature (`auto-title`, `quick-replies`, `chat-assessment`).
- Claude plan limits on Settings → Usage → Limits: on a subscription the tab reads the current utilisation with a throwaway SDK session (no model call), so Claude windows show a percentage. The billing summary shows each subscription's quota windows next to its price and bundled credit.
- Billing summary: Settings → Usage → Billing opens with "Plans and credits at a glance". It shows the monthly cost of active subscriptions per currency, the API credit bundled in plans, the API credit left across all wallets, the credit expiring within 30 days, and two tables: subscriptions (price, next payment, what the plan includes) and API wallets (balance, next expiry with the estimated remainder). A per-grant balance reading (snapshot series `grant:<transaction id>`, e.g. from the OpenAI credit-grants page) replaces the estimate. Without one, the remainder assumes the earliest-expiring credit is spent first. Such readings are excluded from balance forecasts and low-balance alerts. Subscriptions gained an `includes` list (e.g. "200 USD API credit; YouTube Premium", also in the add-subscription dialog). The new endpoint is `GET /api/credit-ledger/summary` and the new MCP tool `billing_summary`. `billing_create`/`billing_update` now accept `expires_at` for grants, `series` for snapshots and `includes` for subscriptions.

- Antigravity plan limits: Cretli reads the remaining share of every quota window with `agy -p /usage` (no model turn). The pools are Gemini models and Claude/GPT models, each with a 5-hour and a weekly window. Readings are stored like the Codex quotas and appear on Settings → Usage → Limits, in `usage_plan_limits` and in the chat context details, labelled "Gemini models · 7-day" and so on. Harness plugins can expose such a reader through `room.refreshPlanLimits`.

- AI quick-reply suggestions, chat assessments and auto-titles can use the Gemini and OpenAI API keys from Settings → Voice. They are listed as "Google Gemini (API key)" (default `gemini-flash-lite-latest`) and "OpenAI (API key)". Both are plain key integrations, so the harness switch does not gate them, and they work while Codex/Claude run on a subscription. The "API key settings" button opens the Voice tab for them, or when no provider is usable yet. A separate "Claude (API key)" provider (default `claude-haiku-5-5`) uses the stored Anthropic key while Claude chats run on a subscription, for example to spend the monthly API credits of a Max plan. It bills the API, so only an explicit choice selects it, never "auto". Anthropic calls no longer send `temperature`, which Haiku 5.5 rejects. The warnings now explain that subscriptions are excluded because starting an agent after every message would be slow and use plan limits.

- Finished todo worktrees are now cleaned up automatically. A server-side janitor runs every 30 minutes by default. It removes worktrees of `done` todos with current integration evidence (or confirmed no code changes) when no chat or delegation still works in them and no descendant todo is open. It also closes executions left `active` after their todo finished. A dirty worktree is removed only when its whole diff is already in the workspace checkout, and that patch is first saved to `data/worktree-results/_carry/` (kept 7 days). Rejected results and anything not provably in the workspace stay for a human. Settings -> Execution -> Worktree cleanup sets the mode per workspace (remove, dry run or off), the interval and the per-run limit, shows the last run with its candidates, and has Preview and Run now buttons; changes apply without a restart. `CRETLI_WORKTREE_JANITOR=0` disables the janitor on the whole server and `=dry-run` limits it to a dry run. The manual "clean finished worktrees" route also removes dirty worktrees whose changes are contained in the workspace, and keeps tree worktrees with open descendants.
- Worktree janitor: a dirty integrated worktree whose patch no longer reverse-applies because the workspace moved on is now removed when it is byte-for-byte the integrated result (the sha256 of its diff against the base equals the recorded `patchSha256` of the integrated cycle; current integration evidence is required on the manual route too). Its patch is kept for 30 days in `data/worktree-results/_carry/long/`. Diff headers with quoted paths (non-ASCII, quotes) no longer keep a contained worktree forever.
- Worktree janitor: a third rule removes a dirty integrated worktree when every file it changed is byte-identical to the integration commit, executable bit included (`evidence.targetCommit`, which must be an ancestor of `evidence.targetBranch`, never a worktree branch) and every file it deleted is absent there. Its patch is kept 30 days in `data/worktree-results/_carry/long/`.

- Antigravity chats can be steered like Claude and Codex chats: a message sent with "steer" during a running turn is written to the live ACP session (the CLI merges it into the current turn) instead of waiting in the queue. Steers that select a skill, start a native command or arrive before the prompt is running fall back to the queue as a follow-up.
- MCP operator: the new `operator_watcher_mode` tool switches the Workspace Watcher between `off`, `observe` and `autopilot`, sets `enabled` and sets or clears `stop_reason` (clearing works like "Clear stop"). `operator_watcher_policy` now covers the whole policy that Settings -> Workspace Watcher edits. That adds quiet hours, the orchestrator harness and model, scouts, feedback-triage caps, auto-integrate caps, recovery settings, triage thresholds, numeric limits and the full worktree layout. Both tools accept `workspace`. Each change needs the operator lease and `confirm: true`. Mode changes and sensitive fields also need a `reason`.
- Windows network helper (cretli-netd): firewall ownership checks read `Owner` from the rule when the Windows build has it there (26200+) and fall back to the security filter. The unguarded read threw under StrictMode, so every expose and close returned `internal` and exposures stayed in `pending_manual`. Reinstall the helper from Settings -> Network to apply it.
- `port_expose` from a chat adds the exposed port to the chat workspace's app registry (`.cretli/apps.json`) as an external LAN app named after `reason`, so the Apps panel shows it with its LAN link. A process started by hand is observed as it is, without a restart, and Cretli never stops it. A port an app already declares is left unchanged; `register_app: false` skips the entry. The entry remembers the process name on the port (`ports[].expectCommand`), and `app_status` and the Apps panel warn (`unexpected-listener`) when another process takes the port later.
- Port exposure: an open ledger entry past its TTL or in `drift` no longer blocks the port. A new `port_expose` (or panel exposure) supersedes it, keeps the old entry in history as `superseded` and reports it in `superseded`. A live exposure owned by someone else is still refused, now with its owner, state and expiry plus a hint for the agent.

- Desktop control now has direct mouse and touchpad modes, pinch zoom and pan, two-finger scrolling, long-press right-click, held dragging, a mobile key bar and full-screen viewing. Local pointer feedback and coalesced movement keep touch control responsive between JPEG frames.

- Chat swipe archiving updates the list on release without waiting for an exit animation, batches server refreshes after consecutive archives, and preserves an ongoing gesture while background state changes arrive. Archiving a top row also preserves the sidebar viewport instead of following it into the archive.
- ESP32 starter 0.2.4 confirms configuration storage before reconnecting Wi-Fi. USB setup recovers a lost acknowledgement by reading a matching persisted receipt, never by automatically repeating the write, and tolerates transient Wi-Fi status-read timeouts.
- ESP32 starter 0.2.3 keeps Wi-Fi modem sleep enabled for ESP-IDF 4.4 radio coexistence, removing the `WIFI_PS_NONE` setting that aborts Bluetooth controller startup before printer discovery (IDFGH-8094).
- ESP32 setup shows the board-reported firmware version separately from the available starter. A copyable local USB diagnostic log retains command timings, scan phases and sanitized reset/panic details, including output arriving just after a failure; it excludes Wi-Fi credentials and device tokens.
- ESP32 USB setup: starter 0.2.1 bounds BLE initialization/discovery, reports scan progress and distinguishes empty results from board crashes, watchdog resets and power drops. Empty scans offer an all-BLE fallback; failed scans release USB for explicit reconnection.
- Browser: manual HTTP(S) browsing by a signed-in human bypasses agent URL restrictions and chat Plan/Ask mode. MCP/SDK tools retain their policy and must navigate again before using a manual document; manual browsing grants no agent permissions.
- The Todo editor (Overview tab) shows an open Watcher scope request with per-file checkboxes and Accept all / Accept selected / Reject; new `POST /api/todos/:id/scope-request/reject` keeps the leaf's backoff.

- Browser access approval can cover the current chat session across subsequent messages, bound to its workspace and approving login until sign-out or server restart. Built-in site approval now explicitly says it lasts for the browser session.

- Archiving settings now expose the shared assessment provider/model, connection test and API key settings. Provider errors link to this panel, and automatic assessment selection skips subscription agents.

- Decisions: Watcher cards now show their project, task, question, option effects and recommendation, preserve a free-text answer draft across refreshes, and show the confirmed answer separately from task completion. Card details include the paginated idea history and available related records; continuation failures expose the backend retry action.
- Chats storage (B5.4): the synchronous chats API is no longer exported from `lib/persist/chats-persist.js` (async-only facade; the `chats.json` code moved to `lib/persist/chats-legacy-store.js`), `chats-sync-compat.js` is deleted, production code and scripts use the `*Async` API, and the `CHATS_SQLITE_RUNTIME_ENABLED` code gate is on. The synchronous run probes read an in-process chat-row index instead of a chat store, so they keep working on the SQLite runtime. No data is switched: without a `chats-backend.json` marker the legacy JSON store stays active.
- UI consistency pass: hard-coded `font-size` values in the todo, settings, git, files, browser and layout styles now use the `--cr-font-size-*` tokens; text fields (`cr-bar-input`, `cr-bar-select`, `cr-bar-textarea` and native `.cr-form` fields) render at 16px under 768px to avoid iOS focus zoom; lesson text is clamped to 300 characters in Settings; the redundant per-harness Statistics headings were removed from Settings.

### Added

- Cretli Chrome extension: when the workspace Browser policy "Cretli Chrome extension" is off, a `chrome_ext_*` call from an interactive chat now shows a consent card in that chat (allow in this chat / always in this workspace / deny) instead of only sending the user to Settings; the tool waits briefly and continues once allowed. See [docs/chrome-extension-bridge.md](docs/chrome-extension-bridge.md).
- Cretli Chrome extension 0.2.4: the tab the agent is driving shows a soft green glow frame with a small "Cretli agent" badge (click-through, reduced-motion aware, only on approved and granted hosts); it fades out a few seconds after the last command.
- Cretli Chrome extension 0.2.5: the popup shows "Access granted" for approved hosts Chrome already granted and refreshes right after a grant, instead of always offering "Grant Chrome access".
- Cretli Chrome extension 0.2.6: automatic updates for the unpacked extension. Set the install folder in Settings (a Windows path works from WSL); Cretli copies each published release into it and the extension reloads itself when idle, keeping pairing and Chrome access.
- Chat widgets, native `todo`: the todo widget (`card`, `list`, `tree`) is a remote control for the todo flow (stage bar, one primary button for the next step, track switch, plan approval as a human click). A `cretli-ref todo=<id>` line renders a card for any harness, with or without a tool call. See [docs/chat-widgets.md](docs/chat-widgets.md).
- Chat widgets, app widgets: the `app` type shows a registry app as a live status card (`view: "status"`) or, in `view: "embed"`, the app's declared widget view in a sandboxed frame through the Cretli widget proxy (loopback `http` ports only, Cretli credentials stripped, response and open-instance limits). Apps declare the view in `.cretli/apps.json`; see [docs/apps-and-ports.md](docs/apps-and-ports.md).
- Chat widgets, custom packages: a repository or the user's data directory can ship a widget as `.cretli/widgets/<id>/` (manifest, HTML, optional tools). A package renders only after the human approves that exact version; it is framed from its approved snapshot with a manifest-declared CSP, and the agent tools `widget_list` and `widget_validate` check packages. Package tool calls pass a deny-by-default allowlist pinned to the widget's own workspace, strict argument validation, Plan/Ask mode checks, a result size cap and host-path sanitizing of results.
- MCP Apps: Cretli hosts `ui://` Views of external MCP servers (extension `io.modelcontextprotocol/ui`). The chat renders the View in a double-iframe sandbox with a JSON-RPC bridge, behind a trust gate: a per-server UI allowlist (empty by default), consent for declared CSP and permissions bound to the View hash, a 2 MiB size cap, per-widget session tokens, rate limits and a metadata-only audit log. Details: [docs/mcp-apps.md](docs/mcp-apps.md).
- MCP Apps on bridge harnesses: Claude, Codex and the Cursor SDK call external MCP tools through the Cretli bridge, so the bridge now records the View each call resolved and the harness' own tool event claims it by chat, tool and canonical arguments (no guessing between calls; entries expire after 10 minutes and are bounded per chat and in total). Managed harnesses (OpenRouter, Mistral, Z.AI, MiMo) get the View directly from the tool loop. Plugin harnesses (OpenCode, CodeBuddy, DeepSeek, Qwen, Antigravity) are listed as not supported.
- Chat widgets, tool gate hardening: tools reachable from app embeds and custom widgets go through one shared gate; it drops `app_status` and `watcher_status` from the widget allowlist, fails closed on over-deep arguments, and sanitizes results (object keys, depth, size, cycles, path boundaries) so a widget never learns the install, data or home directories.
- Harness matrix for chat widgets: `tests/e2e/chat-widgets-matrix.spec.js` takes its cells from the harness registry. Managed harnesses run credential-free pipeline and browser replay cells with a scripted model; core and plugin bridge harnesses have model-driven `@live` cells, run with `npm run test:e2e:harness`. Results, including the pending cells, are recorded in [docs/chat-widgets.md](docs/chat-widgets.md).
- Tests that fail only under load no longer block a leaf or an integration. A host verify now gives a failing test one isolated retry after the main run; a test that passes on that retry is reported as flaky (`flaky_retry_ids`) instead of a new failure. A new Workspace Watcher policy list, `testQuarantine` (`{ id, reason, fixTodoId?, addedAt, expiresAt? }`, at most 50, `reason` required), names tests known to be unstable: they run separately after the others with one retry, their result is shown as `quarantined_ids` / `quarantined_failed_ids` in `delegation_show`, and they never fail the verify or the integration gates. An integration commit lists them in a `Quarantined-tests:` trailer. Expired entries are ignored and reported. Edit the list with `watcher_update` (`policy.testQuarantine`); Settings → Workspace Watcher shows it read-only.
- MCP tool `server_restart` gives agents a safe way to restart the shared server. It uses the in-app drain restart, requires `confirm: true` and a `reason`, and refuses while any delegation or Watcher cycle runs in any workspace, so one chat can no longer kill other workspaces' implementers and reviews. The always-applied agent rule and `docs/agent-operations.md` now forbid restarting a running server with `systemctl restart`, `kill` or a second `npm start`.

- Desktop sessions can select a Virtual Display Driver monitor or temporarily change the main monitor to a supported Windows resolution. Phone matching proposes a mode for review; disconnect restores saved modes, with a separate Windows recovery watchdog for helper failures. Includes a fixed WinGet setup workflow for the virtual driver and phone presets.

- Experimental Devices → Desktop preview for the current Windows primary monitor, with explicit mouse/keyboard control, Unicode text entry and automatic session cleanup. Uses a private Windows/WSL helper and in-memory JPEG frames; opt in with `CRETLI_DESKTOP_ENABLED=1`. See `docs/desktop-preview.md`.

- ESP32 USB diagnostics collapse repeated boot markers, wait longer for post-reset identification and retain the BLE initialization stage, error and heap across a software restart in starter 0.2.2. This preserves fault evidence when a board resets before discovery completes.
- Settings → Data and backups now lists automatic data snapshots, separate SQLite freshness, partial copies and files removed by retention. The panel can start a backup, download a selected file and show offline recovery commands. File downloads require a human login and reject traversal and symlinks; failed database copies remain eligible for retry.
- Experimental Devices → ESP32 / OTA panel for direct local-network firmware updates, with private device tokens, image validation and post-reboot verification. Includes a USB OTG installer with bundled firmware, direct Wi-Fi provisioning, Phomemo BLE printer selection and a network print bridge for original ESP32 boards; no Home Assistant is required. USB installation explicitly resets the board into its application, waits for startup and lets configuration recover after a timeout without reflashing. See `docs/esp32-ota.md`.

- Claude in Chrome access grants: the approval card now offers a scope (this run, chat, workspace, or orchestrator tree) and a duration (one call, 15 minutes, 1 hour, end of day, until sign-out). Settings → Browser lists active grants with revoke one/all, a separate kill switch that outranks every grant and workspace policy, and a bounded audit history without tool arguments or page content. Delegations stay denied unless an orchestrator tree grant is given; an operator client requests access as itself. Permanent grants fail closed until Cretli has a stable human login identity. Cretli gates the whole Chrome connection only and does not isolate domains.
- Quick replies can optionally submit the composer immediately on click, configured in Settings → Chat & agents → Quick replies.
- Chat status now stays beside the composer, including connecting and history-sync hints. The top mode bar shows status only when the composer is unavailable or hidden.
- The chat composer now mirrors the agent status beside the message field. Tapping it opens the bottom action drawer, with commands and skills behind a separate action and an explicit close control.
- Configurable quick replies in the mobile chat pull-up menu, with localized defaults, draft insertion and a shared Settings → Chat & agents → Quick replies editor.
- Files: images now open in a fitted preview and video/audio files use native playback controls, with new-tab and download actions. Media streams support seeking and bypass the text preview size limit; closing or switching the preview stops playback.
- Native subagents: Claude and Codex subagents appear under their parent chat with a read-only transcript, durable history, stable identity and restart reconciliation to an unconfirmed status. Claude and Codex app-server support live updates; the Codex SDK fallback imports history after the turn. The shared adapter contract declares available capabilities, and Agent/Task links open the matching transcript. See `docs/native-subagents.md`.
- Completion archivist: on-demand assessments use the shared archive grace, report open work, and can create selected follow-up ideas before archiving a chat family. Journaled progress supports retries and family restoration while retaining the TODOs.
- Chats: “Check and archive” in the chat actions menu assesses the open chat and, after an explicit click, archives it or turns open items into TODOs first. A refused check now names the gate (`family_running`, `family_recent` with the remaining wait, `family_pinned`, `family_too_large`, `family_archived_member`) instead of one generic message, and the menu item is dimmed with the reason while the chat is working or was just active. A request timeout shows the translated failure text instead of a bare error number.

- Claude chats: the per-chat automatic context compression setting now drives Claude Code's native auto-compaction. When enabled, the chat threshold (50–95%) is passed to the Claude process as `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (overriding the global percentage and `DISABLE_AUTO_COMPACT`), so Claude compacts in place and keeps the session instead of using the SDK summarize + reset path. Changing the threshold restarts the Claude process with resume on the next turn. Chat settings show the setting state and a hint for Claude chats.
- Settings -> Interface -> Browser has a panel for Cretli's own Chrome extension: pair with a one-time code, unpair, approve and remove allowed hosts, a download audit table and a kill switch, plus the workspace toggle `allowCretliChromeExtension`. Docs describe installing the unpacked extension, WSL networking, the `chrome_ext_*` tools and a manual real-Chrome checklist (not yet executed).
- Cretli Chrome extension MV3 bridge: one-time pairing, exact-host approval and audit, kill switch, `/ws-chrome-ext`, and four `chrome_ext_*` MCP tools for opening pages and listing/downloading PDF or CSV documents. The workspace policy defaults to disabled. See `docs/chrome-extension-bridge.md`.
- Product docs site (cretli.com, part 1/3): the static generator (`scripts/build-docs-site.mjs`) now builds a bilingual site (English default, Polish under `/pl/`) with a landing page, shared theme, client-side search index, SEO metadata and an en/pl page-parity check; user docs move to `docs/user/en` and `docs/user/pl`. `website/deploy/pages.yml.example` is an inert publishing example (nothing is published automatically).
- Apps takeover also ends the listener's old watcher parents: `GET /api/apps/status` adds `ports[].listener.ancestors` for foreign-owned ports, the confirm dialog lists them, and `takeover` requires the confirmed PIDs to equal the recomputed set (listeners plus ancestors) exactly, sending `SIGTERM` once to each. The walk stops at shells, PID 1, Cretli and its ancestors, tracked processes and anything outside the workspace. See `docs/apps-and-ports.md`.
- WSL and Termux autostart now give a ready-to-paste stop command (`cretli-supervisor.mjs request-stop`) in Settings and the installer output, so you no longer need to find the supervisor PID.
- UI consistency audit (`docs/ui-consistency-audit.md`), font-size token documentation, `scripts/ui-font-size-baseline.js` and guard tests (hard font-size ratchet, native fields outside Settings, Settings textarea guard and exceptions).

- Devices panel in the app shell: device list with live status badges and a launch-Chrome action, add/edit dialog with copyable connection and cleanup commands (no pairing code is stored), consent-gated script runs with the owner approval card, run history with screenshots, and before/after and cross-device comparisons that show missing values as n/a instead of zero.
- Desktop window (Windows plan step 1.1): a minimal Electron shell in its own `desktop/` package (Electron is not a root dependency) that opens the running Cretli server UI (`CRETLI_URL`, default `http://127.0.0.1:3011`). Navigation stays on the Cretli origin: `will-navigate`, `will-redirect` and `will-frame-navigate` block other origins and missing or invalid URLs; self-signed certificates are rejected. See `desktop/README.md`.
- Settings now show Global, Server, Workspace, Folder and Per item scope badges, refresh names on workspace switches, and separate Browser policy from global Chrome configuration. MCP and MCP Operator badges show the scope picked in their own panel, and a folder-only Browser context names the folder.
- Claude Code permission profiles for Settings → MCP → Connect and operator chats: `prompt`, `cretli_tools` and `edits_bash_guarded` (accept edits, allow Bash/Edit/Write/Read, ask before `git push`, `rm -rf`, `sudo` and similar, deny reading `.env`). New `permissionProfile` field on the connect and Remote Control routes (`allowTools` still maps to `cretli_tools` / `prompt`); Cretli records the rules it added per connection and takes back only those. See `docs/mcp/SETUP.md`.
- Device measurements: consent-gated workspace scripts execute through a private per-run CDP proxy with hardware snapshots, retained history/screenshots and metric comparisons. Includes `device_run` / `device_runs`, REST routes and chat consent cards; scripts are trusted unsandboxed host code. See `docs/devices.md`.
- Internal operator owner thread (stage 2d): human-only `/api/operator/internal/*` routes (`status`, `message`, `pause`, `resume`, `test-event`; session cookie + CSRF, 403 for agent sessions, MCP integrations and widgets), a pinned “Operator” sidebar row with a state chip (`running`, `queued N`, `idle`, `paused`, `budget`, `off`) and no archive/delete action, and a 409 `operator_chat_pinned` answer to archiving it. Deleting a run chat mid-run now interrupts the run instead of failing it. See `docs/operator-internal.md`.
- Devices registry (server side): test phones and computers stored in `data/devices.json`, a connection assistant that generates (never runs) the Chrome DevTools / adb commands with matching cleanup, a live status probe (reachable, asleep, Chrome down, adb missing, timeout) restricted to loopback and private addresses, REST endpoints, and read-only `device_list` / `device_status` MCP tools. See `docs/devices.md`.
- Optional `docker-compose.supervisor.yml` runs the existing Cretli supervisor under Docker’s init process, recovers hung servers inside the container and exposes HTTP health status while preserving intentional stops. Base Docker startup is unchanged.
- Settings → MCP → **Operator chats**: one click starts a Claude Code Remote Control session for a folder (driven from the Claude mobile app or claude.ai/code) with the folder's Cretli MCP connected in the chosen mode. Cretli lists the sessions with their state and link, starts and stops them, and brings marked ones back after a server restart. See `docs/mcp/SETUP.md`.
- Connect and operator chats for Claude Code can skip the per-call approval of Cretli tools: the option adds `mcp__cretli` to the folder's `.claude/settings.local.json` without touching other settings, and Cretli removes only a rule it added when the connection or chat goes away.
- Settings → MCP → **Connect a client on this computer**: one click connects Claude Code, Codex or Cursor running on the Cretli machine. Cretli writes the folder's MCP config for the local stdio bridge and keeps a short-lived access token fresh in a private file itself, so there is no token to copy, no browser login and nothing to renew by hand. Access lasts while the client is used and is revoked like any other client. See `docs/mcp/SETUP.md`.
- External MCP clients can log in with OAuth instead of a static token. `/mcp` now points clients at OAuth discovery; Claude Code, Codex and Cursor register themselves, open a consent page in the browser (workspace folder and mode chosen by a logged-in person, never by an agent session) and renew access with rotating refresh tokens, so the connection no longer breaks when a token expires. OAuth clients appear in Settings → MCP → External clients with the same revoke and mode controls. The login can be approved from another device, such as a phone: when the browser is not on the Cretli machine, Cretli passes the result to the client's loopback callback itself. See `docs/mcp/SETUP.md`.

### Changed

- Chat pages share a 100-row ceiling and enforce a 128 KiB JSON budget in both default and list views, with cursor-safe prefixes and explicit reduction of oversized records. Delegation owner acquisition uses PID/start-time metadata; the socket probe is asynchronous diagnostics only. Health sampling remains at 20 ms pending the human V9 decision.
- Decision cards: a `needs_human` answer is now the durable channel back to the work. Structured cards (`blocker_key`) are deduplicated per todo and blocker and superseded when the todo scope changes; each card keeps an append-only event log (`GET /api/decisions/:id/events`). The chosen option, free text and decision id reach the next Watcher cycle of each related todo ("Resolved human decisions" in the prompt), with an explicit `continuation` (`resume`, `defer`, `none`) tracked per todo and a human retry route (`POST /api/decisions/:id/continuation/retry`). Only the todo waiting for an answer is held back (`awaiting_human_decision`). See `docs/decision-cards.md`.
- Workspace Watcher: for todo lists of 200 or more items the ready/blocked computation runs in the background worker thread instead of the HTTP/WebSocket thread, and review-verify child processes run at background priority. New `scripts/load-test-background.mjs` measures route latency, Watcher readiness and chat streaming under load and fails on errors.
- Chat queue: queued prompts get up/down buttons to change their order before they run. The server reorders the room queue (`queueMove`) and broadcasts the full order (`sdkQueueReordered`) to every client; the order is not persisted across restarts.
- Per-workspace REST endpoints now require an explicit workspace, folder, route key, chat, or widget scope and never fall back to the global workspace selection. See `docs/settings-scope.md` for the route groups and error contract.
- Harness usage events now record the stored chat's workspace key, so workspace filters include token usage and finished runs for folders and file workspaces regardless of the global selection.

### Fixed

- Plan reviewer cooperation can be selected after the new-chat dialog is moved to its portal. Select controls rebuild their dropdown after reconnecting, keep one trigger handler, and participate in the dialog’s Tab, Escape and submit handling.

- Todo chat widgets expose a plan review action beside approval, including references to another workspace. Review starts in the task’s own workspace. The More menu floats above the card, stays within the viewport and supports keyboard navigation, Escape and closing after selection.

- Cretli Chrome extension 0.2.20: the agent pointer stays visible between actions, uses a larger high-contrast arrow, and follows a gently curved ease-in/out path before each click (700 ms by default, capped at 1000 ms). A ring marks the click location. The overlay uses the browser top layer when available so native dialogs cannot hide it; the worker explicitly enables pointer travel even when the page requests reduced motion, and screenshot cleanup remains supported.

- Cretli Chrome extension 0.2.18: page reads and element actions traverse open Shadow DOM, including nested components and slots, with document-scoped refs and existing form-value privacy guards. Navigation waits recognize a completed navigation following the last successful interaction for up to 60 seconds and consume it once. Opening a URL that redirects to an unapproved host (including `www`) requests consent for that exact host before reporting success.

- E2E tests no longer leave `opencode serve` processes behind. Playwright used to SIGKILL the test server's process group, so the server skipped its shutdown and the OpenCode instances it spawns in their own process group kept running (hours later, still writing to the test HOME, even inside removed worktrees). `webServer.gracefulShutdown` now sends SIGTERM, and a reaper in `globalSetup`/`globalTeardown` stops orphaned instances whose HOME is exactly this checkout's E2E home.
- Worktree diff collector: an untracked file whose `git diff --no-index` was cut off (output over the buffer limit), timed out or failed (unreadable file) no longer leaves a truncated or missing piece in the result patch; the collection now fails, so integration results and the worktree janitor never rely on a partial patch. `GitResult.incomplete` marks such runs (a buffer overflow in the synchronous path used to look like a normal exit 1). The collector also ignores repository textconv drivers and `diff.external`, so the patch always carries the real bytes.
- Workspace Scout released a finished or abandoned scan only after its submit TTL plus the stale grace (about 10 hours), so a profile scanned far less often than its interval. Reconciliation probed the scan chat with the scan's request id, while chat-run adapters report state under the executor run id, so the probe always read "unknown". The scan now stores the run id returned by the start and probes with it (scans without one probe the chat as a whole), so a confirmed-idle scan frees its profile at the next Scout pass.
- Antigravity reviews and Plan/Ask chats can call read-only Cretli MCP tools (`todo_show`, `chat_event`, `delegation_reply` and similar). Before, the adapter denied every MCP tool there; Antigravity ends the whole turn on any denied permission, so one `todo_show` also failed every parallel `read_file`, and the review ended without a verdict. Write tools, the `cretli_mcp_call` wrapper and other MCP servers stay denied.
- Desktop connections recover the Windows interop endpoint when a restarted WSL service has no `WSL_INTEROP` environment variable.

- Windows desktop preview performs capture and input on a dedicated thread, avoiding Windows error 170 when the PowerShell host thread already owns windows.

- Browser: the workspace LAN opt-in now permits allowlisted domains that initially resolve to private addresses, including split DNS and hosts-file entries. DNS pins, loopback restrictions, reserved ports and metadata blocks still apply.
- Standalone test scripts now refuse to resolve production data paths without isolation. The MCP todo-tools test initializes its temporary data directory before importing the fake harness, preventing test fixtures from replacing the saved chat list.
- Browser CDP recovers when Chrome was offline at server startup, refreshes the browser WebSocket after Chrome restarts, shares concurrent connections and retries validated localhost address families. Saving an unchanged endpoint retries failed discovery.

- Cursor model capacity errors now retry after 5, 10 and 15 seconds with a live countdown and cancellation while waiting. Run completion and error frames show a single failure message.
- Operator chats (Claude Remote Control) lost the Cretli tools after a server restart: the resumed headless session never asked to approve the folder's `.mcp.json` server and started without it. Connecting Claude Code now approves the `cretli` server in `.claude/settings.local.json` (only Cretli's own approval is taken back on revoke), and starting an operator chat repairs folders connected earlier.
- An operator chat that still lost its Cretli tools can repair itself: a SessionStart hook tells the session to run `scripts/cretli-mcp-heal.mjs`, which asks Cretli (with the folder connection's own token) to re-approve the server and restart the chat; the conversation resumes with the tools.
- Cancelling an autostart change in Settings now restores the checkbox to its saved state.
- Antigravity: an exhausted account quota ("Individual quota reached … Resets in 166h45m41s", sent as the turn's only assistant text) now fails the run as a usage limit. The whole harness is locked until the stated reset, so `model_pick` and the Workspace Watcher stop choosing it instead of starting failing cycles. Relative resets such as `Resets in 2d 3h` are read for every harness.
- First-party Browser policy and Watcher requests wait for the tab’s active workspace at startup and carry its scope; Watcher cached reads stay isolated between workspaces, and voice pause/resume sends the scoped JSON body.
- Claude chats now carry a bounded digest of recent chat history into a fresh native session and show a persisted notice when the context is restored or unavailable.
- Antigravity: model settings group reasoning variants like other harnesses and preserve unsaved selections during refresh. Prompt starts now correlate with optimistic and queued messages, preventing duplicate user cards. ACP configuration separates the model from its thinking level, supports native screenshot attachments and sends cancellation to the agent before process cleanup.

## [0.6.0] - 2026-11-20

### Highlights

- **Harness support tiers.** Claude Code, Codex, DeepSeek and OpenRouter are Recommended, Antigravity is Experimental, every other harness stays available. A new install that completes or skips first-run setup enables the recommended set plus its chosen harness; existing installs keep their choice.
- **Antigravity harness** (Google's `agy acp` CLI), experimental.
- **Faster, reliable tests.** `npm test` runs in parallel by default (~5 min instead of 20+), with a neutral Git config per test; failing test files went from 36 to one timing-sensitive budget (chat write p95 on slow disks).
- **Chat list performance.** A list page at 50k chats is back to ~27 ms (was ~35 ms), and chat writes no longer pay for a retained snapshot.
- **Integration safety.** A tree closed as done without integration can be merged again while its worktree holds the work; browser screenshots are never pruned right after being saved.
- **New README** around the plan → implement → cross-review workflow, with setup moved to `docs/harnesses.md` and details to `docs/overview.md`.
- Plus the chat view, Operator MCP, Docs, browser access, chat archivist and Codex steering work listed below.

### Added

- Add the optional Antigravity harness using the official `agy acp` CLI, with streaming, saved sessions, managed MCP, permission cards, cancellation, model settings and Google sign-in from Settings through the official CLI.
- Chats: completion archivist in archive settings, with bounded model assessments of saved conversations, explicit approval before archiving a family, a durable decision journal, JSON export and family restore. New messages, open TODOs, active descendants and stale assessments prevent archiving.
- Context: non-Claude runtimes, including Codex and Cursor SDK, receive project `CLAUDE.md` instructions automatically through the shared static prompt block. Claude keeps its native loader without duplicate instructions.
- MCP: `chat_move` nests a chat under another chat (like dragging it in the sidebar) or moves it back to the top level when `parent` is omitted.
- MCP: access log of tool calls to external servers (`data/mcp-access.jsonl`, size-rotated): server, tool, chat, harness, mode, outcome (ok / error / denied / unavailable) and duration, never arguments or results, with stored secret values masked in error text. Shown per server in Settings → MCP (**Access log**, `GET /api/mcp/access-log`). Server cards now show compact chips for transport, workspaces, harnesses and that the Operator has no access to external servers.
- MCP: OAuth login for stdio servers that read a refresh token from the environment (Gmail, Sheets, Ads, Analytics, Search Console, or a custom OAuth 2.0 provider). A server's `oauth` block (preset or custom endpoints) adds a **Log in** button that runs the authorization-code flow with PKCE, stores the refresh token as a secret, shows the authorized account, and rejects the wrong account, a missing refresh token or partial consent. When the provider cannot redirect to Cretli (plain-http LAN address) or on request, a paste-the-URL flow finishes the login from any device.
- Operator: tool isolation and audit for internal operator run chats - a default-deny builtin tool allowlist ahead of the Plan/Scout shortcuts, external MCP servers cut off, native tools limited to Read/Glob/Grep inside the run workspace (claude and sdk), one `operator_audit` row per gate decision (fail-closed), and the run-only `operator_note` / `operator_report` tools hidden from the external `/mcp`.
- Operator durable state (dark launch, not wired into boot): internal event queue with an atomic cursor in `operator-journal.sqlite`, journal-reset detection, dedupe/coalescing with a 200-entry keep-newest bound, a lease-based run slot with restart recovery, and audit/event retention helpers (`lib/operator/`).
- **Docs**: a Markdown notes module tied to Todos, Initiatives and Decisions. Each workspace uses one root of plain `.md` files (default `<workspace>/docs`, or an external folder that needs explicit human consent plus a separate `agentRead` grant); paths are validated against traversal and escaping symlinks and notes are limited to 128 KiB. The `/docs` panel offers a collapsible tree, safe Markdown rendering (no raw HTML), wikilinks, backlinks, search, editing with reviewed conflict recovery and human create/rename/trash dialogs. Managed links connect notes with Todos, Initiatives and Decisions, survive moves and deletions as dangling records, and can be created from Todo and Initiative details; chat `@doc` inserts a validated note pointer and todo starts, continuations and watcher cycles list bounded linked-note metadata. Agents read through `doc_list`, `doc_read`, `doc_search` and `doc_backlinks` and can only propose changes with `doc_propose_write`, `doc_propose_append` and `doc_propose_link`: proposals become human-only decision cards that preserve note and link versions, go stale on conflicts, keep decision history and cannot be auto-approved, swiped, voice-approved or resolved from push actions. All direct file, link, config and consent mutations require a human session. Docs configuration and links are included in managed backups. See `docs/docs-module.md`.
- Car mode: plan approval, integration and policy cards can be decided by touch without leaving car mode (voice cannot approve them). Cards show a localized title and summary, can be stepped through, snoozed for 15 minutes or opened in the app, including in another workspace.
- Car mode speaks: it switches read-aloud to short replies, announces agents that finish, fail or wait for you in any workspace, and answers "What's new?". Headset buttons work through Media Session, and the screen stays on while car mode is open.
- Safer voice sending in car mode: a dictated prompt is read back and sent after 5 seconds unless you say "Cancel" or "Send". Stopping an agent needs a long press or a confirmation, and a bare "cancel" no longer stops it.
- Settings → Interface → Voice → Microphone and sound: device status (secure context, microphone permission, speech recognition), microphone, recognition and speaker tests, and the output device where the browser supports it. Microphone errors now name the cause (blocked permission, plain http address, missing recognition service, no device) and link to this section.
- Settings → Voice: **Test key** for the OpenAI and Azure Speech keys, and a masked placeholder shows that a key is saved.
- Car mode: review lesson proposals no longer flood the decision queue. They collapse into one "Review lesson proposals: N" card per workspace that opens Settings → Lessons, where candidates can be selected and activated or withdrawn in bulk.
- Car mode decision cards explain themselves: a localized title, what the decision is about, the workspace, what each option does and the recommendation, also read aloud.
- Voice control: chats can be searched by title, restored from the archive, created, renamed, forked and closed by voice, and a message can be added to the running agent's queue or steered into its turn (same send gate and undo window as a dictated prompt).
- Voice control: git status and commit by voice. The commit is a two-step that reads back the message and file counts, is built in a temporary index from exactly the files read back, and is refused for secret-looking or very large files, symlinks, a merge or rebase in progress, running work in the folder or a task worktree. It does not run commit hooks; push and merge stay touch-only.
- Voice control: stop a running task, list quick commands and run one (two-step when it goes to a terminal; by voice only plain read-only git, read-only gh, `npm`/`pnpm`/`yarn` `test` or `run <script>`, `make` targets and `node <script>`).
- Voice control: list, mark read and dismiss notifications; list Scout proposals and accept or reject one after it was read in this voice session (two-step, never approves a plan); change the read-aloud engine, voice and rate.
- Voice control: running a workspace task and deleting a chat now need a two-step confirmation with the driver's spoken answer. The Realtime tool schema is grouped into family tools and a test keeps it under the token limit for OpenAI and Gemini.
- Voice control: in OpenAI Realtime and Gemini Live, starting a todo, cancelling a delegation and answering an agent's permission request now also need the driver's spoken answer after the question.
- Voice control: a commit by voice is refused when a file has staged changes that differ from its working copy or when the repository requires signed commits; the user's index is refreshed under git's own index lock, so a concurrent `git add` is never lost.
- Voice control: chat search also looks through the message text of the chats in the workspace (`GET /api/chats/content-search`, bounded in time and size, snippets marked untrusted); title matches come first, and a search that hit a limit is reported as partial.
- Todo and Watcher: a ready todo held back only by an unapproved plan reads "Waiting for plan approval" in the Todo list and as `execution_state: waiting_plan` in `todo_list` / `todo_show` (same plan gate as the Watcher, including approval on any ancestor). Proactive planning no longer stalls on such todos, and `operator_watcher_status` reports `ready_blocked_by_gate` and `stale_doing` leaves (doing with no live cycle or claim for 24 h, `CRETLI_STALE_DOING_HOURS`), without changing their status.
- Operator: state transitions (review failed, scope request, needs human / blocked, integration ready, Watcher stopped or cleared) are written to the operator journal once per real change, and `GET /api/operator/events?since=&types=` long-polls them (local, behind auth), so the operator wakes on events instead of a cron. A daily "Waiting for you" notification lists plans to approve, failed reviews, needs-human items, blocked trees and stopped Watchers, with project names only (no paths).
- Watcher decision log: consecutive identical "nothing to do" decisions (same reason, rejections and counters) merge into one entry with a count and a first/last time, idle entries are trimmed before important ones, statistics count the merged occurrences, and the "Why?" view shows ×N with the time span.
- Chat attachments accept video (mp4, mov, webm, mkv, m4v, 3gp). The file is streamed to `data/uploads/` (`POST /api/upload-video`, limit 500 MB by default) and the prompt carries `[Video: <path>]`, so the agent inspects it with its own tools.
- Uploads retention: screenshots and videos in `data/uploads/` are deleted after 30 days by an hourly sweep.
- Settings → Chat and agents → Files: allow or block video attachments, set the maximum video size and the retention window, see how much the uploads folder holds, and clean it up (or delete everything) on demand. `CRETLI_UPLOAD_VIDEO_MAX_MB` and `CRETLI_UPLOADS_RETENTION_DAYS` (`0` = keep forever) remain as fallbacks when the setting is unset.
- **Car mode** for working by voice on a phone. Without an OpenAI or Gemini key the header voice button now dictates through the browser's own speech recognition: a pause ends an utterance, short phrases ("stop", "next agent", "switch to shop", "option 2", "yes") run as commands and anything else becomes a prompt; the microphone pauses while answers are read aloud. A new car view (header button, or say "car mode") shows one status word per agent, the pending decision card as big numbered buttons with a separate confirm step (plan approvals, integrations and policy upgrades still need the app), and a second screen that lists every agent of every workspace, switchable by tap, drag or voice. New voice tools: `cycle_agent`, `car_mode`, `choose_option`, `confirm_choice`, `orchestrator`, `list_agents`, `switch_agent`. Agent presence rows gain an additive `inputRequested` flag.
- Read-aloud has a new **Short summary (agent)** mode, aimed at driving. In it the agent writes a 1-3 sentence spoken version of each answer with the new `voice_reply` MCP tool and only that is read aloud; the full answer stays in the chat and the marker asking for the summary is not shown in your message. If a turn ends without a summary, the read-aloud button offers to read the full answer once. Voice control understands the mode ("read it short").
- Open chats can now pick up changed MCP tool schemas without a new session. Settings → MCP has a **Refresh tools** button, `POST /api/mcp/servers/:id/refresh` returns `{ ok, tools, changed }`, and the builtin `mcp_refresh` tool lets an agent do the same for one or all external servers. A refresh drops the cached tool lists of the server for every chat and closes its pooled connections without touching settings, revision or secrets, then sends `notifications/tools/list_changed` through the bridge; clients that ignore it see the new schemas at their next `tools/list`.
- Settings → Connection → Network now includes supervisor status, process IDs, last failures and recent redacted logs. Supervision can be disabled or enabled without disconnecting Cretli; restarting the supervisor also reloads its code and restarts the server. Restart requests wait for active work and share the update operation lock.
- Local file links in chat answers open in a preview dialog using that chat's workspace or execution worktree. Markdown reports render directly, with relative links resolved from the document directory.
- Chat image previews support pinch-to-zoom up to 8×, dragging the enlarged image, and double-clicking to zoom or reset.
- A chat about to be archived automatically now shows a notice under the conversation with the remaining time, a draining bar and **Postpone archiving**, which restarts its idle time without moving it in the list. A parent chat no longer shows the archive countdown while one of its subchats is running, starred or unread, since it would not be archived then anyway.
- Automatic archiving now keeps chats with an unread result, on by default in Settings → Chat & agents → General. With the option on, idle time counts from the last message or the last time you opened the chat, and restarts each time you open it. Delegated subchats and chats started by Cretli do not count as unread, so they are still archived as before.
- Apps panel: an app already running outside Cretli can now be taken over. When its port shows a conflict, **Take over** replaces Start: after you confirm, Cretli ends that process and starts the app as its own run, with Stop, Restart and the console. It works only from the panel and only for a process running from that workspace. `${workspaceFolder}` in a task's `options.env` is now substituted too.
- Images an agent mentions by local path now appear as thumbnails under its answer. At the end of a Claude, Codex or Cursor SDK run, Cretli copies up to six PNG, JPG, WebP or GIF files (20 MB each) into the chat's media, so they stay viewable after the originals are gone.
- Development plans tab: initiatives grouped by now / next / later with separate status, horizon and priority, editing with conflict handling and a draft that survives reloads, research split into evidence and hypotheses, history, and linking or creating Todos as ideas without starting anything. Works on a 360 px phone screen and by keyboard.
- Opt-in tool-result compression (`CRETLI_TOOL_RESULT_COMPRESSION=1`, off by default) is now decided only by the server process. `/api/mcp/bridge/call` returns an explicit `compressed` boolean and the stdio bridge follows it instead of its own env or the text prefix, so bridges that do not inherit the env no longer drop the compressed output. `result_full` recovers the exact original by paging and is listed only while the flag is on.
- Apps can declare task `dependsOn` prerequisites, and `autoStart` apps start once on boot after the update gate opens.
- Claude chats and delegations start with less tool and rule text. The Cretli bridge keeps the protocol tools in the first prompt and leaves the rest of the catalog to tool search (`CRETLI_MCP_DEFER_TOOLS=0` restores the old behaviour). The UI rules moved to the `cretli-ui` skill, and the always-on Browser rule is now short.
- Apps can now describe something Cretli does not run, such as a system nginx: use `"start": { "external": true }`, or leave the start command empty in the Add dialog. Cretli watches the port and can expose it, without Start or Stop buttons. Ports opened by a forwarding rule made outside Cretli now show as "Exposed outside Cretli" with their LAN link.
- The sidebar filter button now opens a menu with checkboxes: "Active workspace only" and a new "Active chats only", which shows chats that are running or waiting for an answer, plus the open chat. Search still spans everything.
- Claude transcripts now default to 365-day retention in Cretli-owned homes, with a configurable 30–3650-day setting, preserved user values, directory status and cached storage sizes in Settings → Usage.
- Browser performance recording through `browser_trc_start`, `browser_trc_status` and `browser_trc_sum`: asynchronous CDP capture with bounded private files, tab-specific task metrics and sampled function times.
- Reports tab in the Todo panel: open `cretli_feedback` reports leave the main list and get their own tab with a live count. Reports are grouped by source workspace, with external and operator clients in their own groups. The tab is hidden when no report is open.
- Claude in Chrome as a Browser option: a per-workspace Browser policy setting lets interactive chats on every harness use the extension through shared `chrome_tools` / `chrome_call` MCP tools; Claude also retains its native tools. Uses the existing Claude Code subscription login independently of chat API authentication, without a CDP endpoint. Off by default; delegations, Watcher and read-only modes never get it.
- Interface size setting (Settings → App → Appearance, 80–110%, per device). Desktop screens now default to 90%; phones and tablets are unchanged.
- Settings theme gallery with palette previews, keyboard navigation, and separate light and dark themes when following the system appearance.
- "Integrate subtree with agent (N)" in a parent todo's row menu: one bulk-integrate chat smart-merges every eligible leaf of the subtree in tree order, instead of a smart merge per child. The batch API accepts `rootId`; external operator clients get `operator_integrate_tree` and `operator_integrate_status`.
- **Agent MCP tools for apps and ports.** `app_list`, `app_status`, `app_start`,
  `app_stop`, `port_status`, `port_expose`, `port_close` and `net_env` let agents
  manage registry apps and LAN exposures without `netsh`/PowerShell. With the
  exposure policy `ask`, `port_expose` shows an "Allow once / Deny" card in the chat
  (`GET`/`POST /api/port-exposures/consent`, live frame `portExposeConsentChanged`).
  Archiving a chat denies its cards and closes the exposures it owns. See "Agents (MCP)"
  in `docs/apps-and-ports.md`.

### Changed

- Claude Code harness: the isolated optional install moves to `@anthropic-ai/claude-agent-sdk` 0.3.328 and `@anthropic-ai/sdk` ^1.10 (`optional-packages/claude-agent-sdk`); run `npm install` (or `node scripts/install-optional-claude-sdk.js`) after updating.
- Harnesses: Settings → Harness marks each harness as Recommended (Claude Code, Codex, DeepSeek, OpenRouter) or Experimental (Antigravity); every other harness stays available. A new install enables the recommended harnesses plus the one chosen in first-run setup; existing installs keep their enabled list. Tiers live in `lib/harness-tiers.js` and are described in `harnesses/README.md`.
- MCP: `watcher_stale_files` is now `watcher_stale`; the bridge-encoded name exceeded the 64-character tool-name limit of MCP clients. The old name still works as an alias.
- Tests: `npm test` runs files in parallel by default (half the CPU cores, at most 12); `--jobs 1` keeps the sequential run. Every test process gets a neutral Git config, so results no longer depend on a global `core.autocrlf`.
- A message sent while the agent works now goes to the queue instead of being steered into the running turn. A queued message has a **Steer** button that injects it into the turn without cancelling it (new `queueSteer` WebSocket control; an undelivered steer stays queued). Holding **Send** offers **Steer the running turn** to steer at once. Codex chats on the app server can steer too; the composer only used to steer Cursor SDK and Claude chats.
- Queued messages stay pinned to the bottom of the chat; new agent output appears above them.
- An injected steer no longer shows twice (a leftover "queued" card plus a sent card). A steer the Cursor SDK refuses is no longer left as a stale queued card; its text goes back to the composer.
- Claude context assembly uses a shorter skills catalog introduction and project rule while retaining full skill descriptions. This project opts into session-aware instruction deduplication for Claude; manifests distinguish assembled UTF-8 bytes from sent payload bytes. Provider token and cost savings remain unmeasured.
- An offline or slow external MCP integration no longer hides all Cretli tools from Codex and other bridge harnesses. Builtin tools remain available, external catalogs load concurrently within a bounded startup wait, and late tools trigger a catalog refresh notification.
- Autostart settings recognize an existing system-wide `cretli.service`, including on WSL without Windows login variables. The panel shows its actual enabled state and explains that systemd manages it, instead of reporting an unsupported platform or showing an unusable toggle.
- Browser policy keys no longer depend on the server's working directory: a `cretli:ws:` workspace id is used as is in `browser-policy.json` and in the encrypted storage state. Keys saved in the old `<cwd>/cretli:ws:<id>` form are migrated on first use (registered ids) or parked under `legacyKeys` (unknown ids), and saved storage consent is renamed to the new profile. Agent tools, the session manager and the Claude Chrome check now resolve the same policy key for the same chat. Settings → Browser shows the workspace by name and lists folders that have a policy of their own, with a remove action.
- New `docs/settings-scope.md` describes which Settings are global, workspace or folder scoped, with one shared scope resolver (`lib/workspace-scope.js`).
- `todo_start` on a tree root no longer starts a depth-1 orchestrator delegation that cannot delegate when `CRETLI_DELEGATION_MAX_DEPTH` < 2. It returns the prepared orchestrator chat, prompt, depth info and a warning instead of a success-looking message.
- App `start.cwd` may be an absolute path inside a Git worktree of the workspace's repository, so an app can run from a sibling worktree. The app MCP tools already use the chat's workspace instead of the active one; a test now covers it.
- Chat list pages are served in `last_activity_at DESC, id DESC` order (keyset cursors). The sidebar keeps its stable creation-date order: it sorts the loaded pages client-side, so opening or using a chat never moves it.

### Removed

- Legacy Agents tab, Cursor CLI definition runner and interval schedule. Use chat skills, delegations, Watcher, Scout or `check_schedule` instead. Existing `/agents` links open `/chat`. Agent definitions remain available through `agent_list`; Rules and agents loads directly from Settings → Chat & agents.

### Fixed

- Chat list: a list page re-indexed every chat into the operator-run index on each read, so a page at 50k chats took ~35 ms; pages of an unchanged store revision are no longer re-indexed (~27 ms).
- Chats: the legacy backend kept the last parsed chats snapshot alive after the catalog finished paging, which slowed every later chat write through GC; it is released after the last page.
- Todo integration: a tree closed as `done` without integration can be merged again while its worktree still holds the unintegrated work. Its status stays `done`; a done task without a live worktree, or one completed during the preparation, is still refused.
- Browser screenshots: retention could delete the screenshot it had just saved when several were taken in the same millisecond, so the agent received a path to a missing file. The new file is now always kept.
- Provider keys (OpenAI, Gemini, Azure Speech): saving or removing a key refreshes the credential state before the settings hints are drawn, so a display error can no longer leave a stale "not configured" state.
- Harness settings: Antigravity and MiMo now have navigation tabs, so their Overview rows open the matching configuration panels.
- Chat file previews: files outside the chat workspace, including temporary reports, can be opened with an explicit action for that preview. Other external links still require their own action; widgets and MCP clients cannot use this access.
- Browser: a global access dialog names the requesting chat, with approval or refusal from any panel. Claude in Chrome can request permission for the current run without opening Settings; that approval survives chat disconnects and stays bound to the approving login and run. Pending built-in Browser navigation requests also appear globally.
- Codex: steering works by default through app-server, including the queued message's Steer action. Late replies and cancellation preserve undelivered text without a false delivered echo. API-key sessions use process-only login without replacing saved ChatGPT credentials; MCP failures retain their error text and status. Set `CRETLI_CODEX_APP_SERVER=0` to restore the exec SDK.
- Chat view: in long tool-heavy runs, scrolling or paging older history no longer swaps the live tail for stale "Activity" cards with spinning chips. Evicting a card now parks every record merged into it (a tool's `completed` update included), and paging older history never drops live cards that cannot be restored.
- Chat view: tools that run after an answer or a question open a new Activity card below it instead of joining the run's earlier Thinking tray above the answer; a queued prompt pinned at the bottom no longer splits one turn into a card per tool.
- Chat view: an answered question card no longer reloads with live buttons. `questionResolved` records are now saved with the chosen answers (they were rejected by history validation), and a finished `AskUserQuestion` call closes its card in older chats too. A resolved card drops its input and actions, keeps the chosen option highlighted and shows "Answer: …" under each question.
- Chat view: after a reconnect, the partial Thinking snapshots replayed from the room no longer stack a new Thinking card per fragment; they update the saved Thinking block, whose full text stays intact.
- Chat view: the top of a long single-turn chat reads as the start of the history instead of a stale "Turn segment N of M" once the opening prompt is loaded.
- Chat view: agent replies no longer disappear while your own prompts stay on screen. The mounted window only parks cards below the fold as one contiguous run from the newest card (a prompt echo without a history record stops it), restores a parked tail step by step without jumping to the end, and keeps every record of a streamed answer together. A history replay (opening a chat, resuming on mobile) resets the room watermark to what it rendered, so a catch-up fetches answers it wiped, and live answers the server has not saved yet are carried over the replay without being saved, buffered or read aloud again. An answer that repeats earlier thinking is no longer dropped after a tool call, and paging older history mid-answer no longer overwrites the live text.
- Chat view: scrolling is predictable. Auto-follow is released only by scrolling up, never by content growing, and a queued frame no longer pulls a reader back down; a resize observer keeps a following view at the bottom when the keyboard opens or images load, also while a history replay renders. A queued prompt starting, the end of a replay and a focused card button no longer move a reader; switching chats returns to the place you left. Opening a chat paints cached answers as rendered Markdown and shows "Loading conversation…" instead of an empty pane.
- Sidebar: dragging a nested chat so that it lands on the top level no longer detaches it silently; a dialog asks first and declining keeps the previous layout.
- Docs review follow-ups: proposal cards use a 48 KiB budget and all proposing chats share a 1 MiB pending budget per workspace, with explicit errors for oversized proposals; duplicate proposals are rejected and pending cards are capped per chat and workspace; saves stay bound to their original workspace and retire stashed drafts only after success; agent proposal responses no longer include the absolute workspace folder; inline code stops at paragraph boundaries, links to skipped notes stay unknown when diagnostics fill up, and workspace switches preserve unsaved drafts.
- Car mode with Realtime voice (OpenAI Realtime, Gemini Live): the model can no longer stop an agent or send a waiting prompt on its own. Both need the driver to speak after the question, and the undo window waits until the model has finished speaking.
- Read-aloud no longer goes silent after cancelling an OpenAI or Azure voice, and a new "read" right after a cancel is no longer lost.
- Headset buttons in car mode work after a reload on the first tap; closing and reopening car mode quickly no longer corrupts the playback state.
- Microphone diagnostics: scrolling no longer stops a running test, nothing stays attached after leaving the panel, and a late output-device switch is undone instead of moving the sentence mid-way.
- Read-aloud no longer re-reads the whole answer from the start on every streamed chunk, and no longer speaks stray markdown markers (`**`, `*`, backticks, half-written links); only newly completed sentences are queued and the unfinished tail is spoken when the block or run ends.
- Tasks now lists active runs and reconnects their terminals using the workspace of the current browser tab. Browser session requests and the live channel carry that same local scope. Review lessons accept registered workspace folders even when the server global selection points elsewhere.
- Files now uses the workspace selected in the current browser tab for the folder menu, directory tree, preview and Git decorations. Choosing a folder no longer changes the global workspace setting, and late responses from a previous workspace are ignored.
- Claude in Chrome detects subscription login independently of the Claude chat billing mode. The extension bridge uses subscription credentials even when API or third-party provider billing is selected for chats.
- The interrupted-run banner now offers recovery only for the latest chat turn, preventing duplicate Resume / Keep stopped rows from historical interruptions and keeping them hidden after the latest turn is stopped or completed.
- Sidebar status refreshes no longer patch Lit-managed rows twice in the same frame. Send-bar layout updates reuse a pending animation frame and skip unchanged CSS variable writes.
- Sidebar chat clicks now navigate to the selected chat after the workspace switch, preventing a previous `?chat=` link from restoring the old selection. Empty histories on non-Cursor harnesses no longer request the Cursor-only SDK messages endpoint and return HTTP 400.
- A delayed history sync no longer adds a second user message below the agent's reply: the saved record adopts the existing live message and gives it its durable history reference. Separate sends with identical text remain separate turns.
- MCP feedback reports are independent todos in the Reports category. Existing reports keep their IDs, chats, plans and history while leaving the shared parent, so planning and worktree ownership no longer bind unrelated reports together. The Reports tab shows a flat list.
- Browser tools keep the same session through chat disconnects and reconnects, including when another device opens the chat. Ownership stays with the agent run; a new run without an open UI still gets a private system Browser, and logout or login expiry revokes access. Native Cursor SDK tools follow the same rules when their connection is reused. Ownership errors now explain how to recover instead of implying another chat took the Browser.
- A server restart no longer locks Codex models out for 24 hours. When a restart killed a Codex run, Cretli reported it as "the selected model may not be available" and treated that as a model rejection. Such a run now reports that Codex exited without giving a cause, or that the server is shutting down. The raw Codex error is logged as `[codex-ws] run failed`.
- Delegation children can now start their own child jobs while their orchestrator delegation is still occupied. The orchestrator's own row is excluded from its width, workspace-write and tree-slot blockers; sibling/foreign parent locking remains in force. Delegated orchestrators can write their own workflow state, and a failed first `todo_start` delegation restores the Todo's prior `idea` or `ready` status.
- MCP chat workspace checks now resolve home, symlink and trailing-separator aliases before rejecting a chat as out of scope.
- Port exposure through the Windows helper now works over Remote Desktop. The helper looked for the signed-in user only on the console, so RDP users always got `no_user_session`; it now accepts any session of the configured user, including a disconnected one. The helper also passed the WSL distribution name in quotes, which `wsl.exe` rejected, so every expose ended in `wsl_unavailable`. Reinstall the helper to get both fixes.
- Workspace Watcher: a ready todo waiting for plan approval at the head of the queue no longer stalls the Watcher. It is skipped (listed in "Why?" as `skipped (awaiting plan)`) and the next eligible todo starts in the same tick; the plan approval push is still sent once per todo.
- Images an agent reads now show as a real preview in the tool details, captioned with the file path, instead of a tiny chip under a raw `[image: …]` line. Tap to open it full size.
- After creating a chat or fork, the cursor lands in the message field, so you can start typing right away.
- The New chat dialog no longer waits on "Checking availability…": Create is available immediately, the check runs in the background, and only a known problem (usage limit, harness not ready, no model) blocks it. The server still verifies the harness when the chat is created.
- A Claude Thinking block no longer shows the same paragraph twice during streaming, which used to clear only after a page reload.
- On desktop, Browser and port consent cards in a chat no longer sit behind the fixed send bar, so their buttons can be clicked.
- MCP reports no longer wait for each other: a report can be started on its own instead of failing with "finish earlier subtasks", and open reports no longer fill the Blocked tab.
- Opening an archived chat from the sidebar no longer jumps to a different chat and no longer empties the open archive list. An open archive section now refreshes only the current workspace instead of downloading every archived chat, and archived summary chats no longer take background sockets. Sidebar search, archiving and restoring no longer load the whole archive into the chat list, and clicking a chat in another workspace no longer opens a third chat or reports a link conflict.
- A message sent by another Claude chat now appears in the receiving chat as a "Message from another chat" card with its text, the sender and a link back, and it no longer looks as if the agent acted on its own.
- Reopening a chat whose WebSocket stayed open in the background no longer leaves the send bar on "Connecting…" after the agent finishes, which used to need a full app reload.
- Thinking blocks no longer repeat their text while streaming: when a Claude, Qwen or OpenCode run thinks again after a tool call, the new thought starts its own paragraph in the same block.
- Claude background-task counts now appear between turns and after refresh; background notices render in the rich view and retain their run id for room replay. Silent live shell tasks survive the former 30-minute hold limit.
- Claude chats no longer lose background agents: the process stays alive for them after the last client leaves (while the CLI reports live tasks), the model's answer to a finished task appears as its own run, and a resumed session no longer ends the new prompt on an empty task notification
- A finished parent whose subtasks still hold un-merged worktree results is no longer offered "Verify and integrate" / "Confirm integration", and the server refuses to verify it (`descendants_awaiting`); bulk integrate no longer queues such a parent as a verify entry.

### Security

- The built-in Browser now really runs Chromium inside its sandbox. Playwright adds `--no-sandbox` on its own unless asked for the sandbox, so every built-in session ran without it. Now only `CRETLI_BROWSER_ALLOW_NO_SANDBOX=1` turns the sandbox off. If Cretli runs as root without that setting, built-in sessions fail at launch; run Cretli as a non-root user or set it deliberately.
- Playwright updated to 1.64.1 (Chromium 156). When Cretli falls back to a system Chromium older than Playwright's build, it now warns at boot and in the runtime status, since a distro package can be missing many security fixes.

## [0.5.0] - 2026-10-25

### Changed

- Archived chats stay editable: Send asks to restore the chat, then sends the message.
- **In-process frontend HMR removed.** The `frontHmrEnabled` setting,
  `start:hmr` and `start:no-hmr` scripts, in-process HMR code, and the
  `webpack-dev-middleware` and `webpack-hot-middleware` dependencies are gone.
  Development uses the external `npm run watch:front` watcher and the PWA
  update banner. Legacy stored `frontHmrEnabled` values are ignored.
- **Idle-chat auto-archive runs on a shared periodic job runner.** The standalone
  timer is gone; the job starts in the normal and degraded boot paths and appears
  read-only in `GET /api/wakeups/status` `jobs` and the Wake-ups settings tab.
- **Automatic restart recovery is gated per adapter (R20).** Policy `automatic`
  now also requires a `validated` adapter (`adapter_not_validated` otherwise);
  no adapter is validated yet, so automatic stays opt-in and inactive. See
  "Automatic (opt-in)" in `docs/recovery-contract.md`.
- **Recovery rollout notes (R19).** `docs/recovery-contract.md` now has a
  "Rollout" section: restart recovery stays in `manual` mode (`automatic` is
  opt-in and off by default), no adapter is marked `validated` yet, and manual
  resume only works for runs that reached `interrupted` through the normal finish
  path (runs killed in flight are classified at boot but not yet resumable). The
  operator checklist covers the process supervisor, OOM diagnostics and the
  watcher history repair tool. New SIGKILL suites:
  `tests/recovery-chat-run-crash.test.js` and `tests/workspace-watcher-crash.test.js`;
  the default policy is asserted in `tests/recovery-policy.test.js`.

### Added

- **Context unification: final validation, matrix and rollback.** New
  `docs/context/migration-validation.md` records acceptance status, the decision
  to keep comparison mode observational (the real send path stays on the legacy
  builder), the live-test gaps per harness and every rollback switch; the harness
  matrix gains a live-test column. `tests/context-migration-validation.test.js`
  pins one registry source, assembler/legacy equality, portable formats, the
  measured repetition saving of `instructions.dedupe` and the rollback switches.
- **MCP workspace registry tools.** Builtin `wsreg_list` (read), `wsreg_add` and
  `wsreg_remove` let an agent register or remove a project in the workspace
  registry without editing `data/config.json`. Adds are idempotent and never
  switch the active workspace; removal needs `confirm: true` and refuses the
  active workspace without `force_active`. See "Workspace registry tools" in
  `docs/mcp/SETUP.md`.
- **Decision-classifier backend for the `model_pick` complexity signal
  (shadow).** Optional `complexityClassifier` config (`basal` self-hosted,
  `jev` via OpenRouter; `openai-decisions` listed but unavailable) adds a
  closed-list `complexityShadow` record (level distribution, risk, domain,
  needs-tests, confidence bucket) to the pick journal and `complexity_shadow` to
  the `model_pick` response. Off by default, fail-closed, remote backends need
  `allowRemote`; a pick never waits for the backend (cached, single-flight,
  background classification) and selection and `complexityPolicy` are
  unchanged. `scripts/eval-complexity-classifier.mjs` reports accuracy, Brier
  and calibration against the heuristic. See "Complexity classifier backend
  (shadow)" in `docs/model-pick-decisions.md`.
- **Bulk integrate over MCP.** New built-in MCP tool `integrate_next` is the
  twin of `POST /api/integrate-batch/next` (same handler and capability token,
  additionally scoped to the caller's workspace). The batch prompt now names it
  as the preferred call and keeps curl only as a fallback; the per-entry rules
  point at `smart_merge_report` / `integrate_next` instead of a nonexistent
  "fenced legacy report" and are sent once (`rules` field) instead of being
  duplicated in the entry prompt.
- **Todo start prompts follow the tree plan gate.** `findApprovedPlanAncestor`
  (`lib/todo-tree.js`) feeds the executor/orchestrator and "do everything"
  prompts, so a todo under an ancestor with a human-approved plan is executed
  instead of being re-planned and stopped for approval; `todo_show` prints a
  `plan_gate` line and returns `plan_gate` / `plan_approved_by_ancestor`.
- **`todo_integration` action `prepare` over MCP.** Builds the worktree result
  patch (lock-guarded, same path as REST `prepare`); the "do everything"
  orchestrator prompt now calls it instead of naming library files an agent
  cannot run.
- **Audited review recheck in MCP.** `delegation_start` records the `allow_recheck`
  override (alias `allowRecheck`) of the `review_recheck_no_material_change` gate on
  the delegation record and shows it as `allow_recheck` in delegation rows.
- **Credit ledger, DeepSeek balance and forecast.** Durable, auditable prepaid-credit
  ledger (corrections and withdrawals append rows), DeepSeek `/user/balance` readings
  stored per currency, balance forecast with explicit uncertain states, once-per-crossing
  runway alerts, MCP/screenshot import and a billing section in Usage and the harness
  card. A fresh `is_available` reading unlocks only the matching account's
  insufficient-balance limit. See `docs/credit-ledger.md` for sources, time/currency/expiry
  rules and coverage limits; end-to-end scenarios in `tests/deepseek-billing-e2e.test.js`.

- **Subscription register.** Plans paid by subscription (provider, plan, price, monthly or
  yearly cycle with month-end/leap-year handling, state, next payment) recorded manually or
  from a screenshot via the existing billing MCP tools and a Usage section. Planned payments
  stay planned until confirmed with evidence; limits and reset times come from the existing
  plan-limit history and stay independent of the payment cycle. Nothing buys, renews or
  cancels a plan. See `docs/credit-ledger.md`.

- **Incremental chat-history storage pilot.** `lib/storage/chat-history-store.js`
  and schema v3 provide receipt-backed append/coalescing, producer-scoped dedupe
  retained through trimming, transactional sequence allocation, durable revisions,
  keyset reads, epoch resets, producer fencing and explicit legacy-queue
  reconciliation. The library uses the existing SQLite worker and group committer;
  accepted writes resolve after COMMIT. No production caller or user data is
  migrated. Protocol and stable operation identities are documented in
  `lib/storage/chat-history-store.md`; `scripts/storage-chat-history-bench.mjs`
  measures isolated synthetic workloads against the A1 latency/queue budgets and
  reports the limits of its disk-I/O comparison.

- **Storage migration runner and caller owners.** `lib/storage/migration-runner.js`
  (restart-safe ordered `sql` / `atomic` / `chunked` data steps journalled in
  `storage_migration_journal`; per-chunk transactional cursor, crash resume, checksum
  fail-closed, bounded retry attempts, `assertWritable` before each transaction and
  COMMIT, backup callback required for `touchesUserData` steps, dry-run, progress
  events; mechanism only, see `lib/storage/migration-runner.md`). `docs/storage-callers.md`
  gains an Owner column per caller (credential stores `auth-sessions` and
  `push-subscriptions` stay files), enforced against the registry adapters/secrets by
  `tests/storage-callers-contract.test.js` with negative checks. A step that ends its own
  transaction is journalled `failed`, never `done`; `resetFailedStep` keeps a chunked
  step's cursor unless `discardProgress: true`.

- **Storage coordinator, fencing and restore pause.** `lib/storage/coordinator.js`
  (control directory outside restore paths with an atomic owner lease, a fencing
  high-water mark and a restore-pause marker; strictly increasing epochs; takeover only
  for a dead or expired owner; `guardHost` injects the owner epoch and refuses writes
  while fenced or paused for restore) plus schema v2 (`storage_fencing`), a `fenceEpoch`
  request option checked inside the write transaction (`conflict` / `fenced`,
  `not_committed`) and a `fence` control op. Not wired into startup yet; see
  `lib/storage/coordinator.md`. The control lock is token-checked and never broken while
  its holder is alive; garbage control-file fields, a corrupt restore marker and a missing
  `storage_fencing` row fail closed (`corrupt`); pause/resume verify the lease; an owner
  observes an externally written restore pause; guarded writes need `activate()` first.

- **Storage runtime gate and typed storage errors.** New `lib/storage/runtime-check.js`
  (`checkStorageRuntime`: Node >= 22.16, bundled SQLite >= 3.51.0, foreign keys and the
  `node:sqlite` backup API) and `lib/storage/errors.js` (`StorageError` with stable codes,
  safe `toJSON`/`fromJSON`). Not wired into startup yet.

- **Consolidated store lifecycle and core schema.** `lib/storage/db-lifecycle.js`
  (`openStorageDb`: runtime gate, verified WAL/FULL/foreign keys/busy_timeout; an
  existing store is checked once on a read-only connection — `application_id` brand,
  header schema version, `schema_version` history, `integrity_check` +
  `foreign_key_check` — before any write, so a corrupt store fails with `corrupt` and
  its main file and `-wal` stay byte-identical; `create: false` reports `missing`
  instead of creating an empty store), `lib/storage/migrations.js` (forward-only,
  atomic `schema_version`, write lock only when steps are pending, newer-than-known or
  foreign schema refused with `conflict`, gaps reported as `corrupt`),
  `lib/storage/sqlite-errors.js` (SQLite/errno to `StorageError` codes; only busy and
  real I/O failures are retryable; constraint violations carry `sqliteCode` and
  `constraintKind`) and schema v1 with the `command_receipts` table. Not wired into
  startup yet; `integrity_check` is O(size) and must run on the storage worker.

- **Storage worker with a bounded fair queue.** `lib/storage/worker-host.js` runs the
  consolidated store in one `node:sqlite` worker thread (`lib/storage/sqlite-worker.js`):
  one whole transaction per message, synchronous named handlers only (no SQL from the
  main thread), one request in flight, typed errors with an explicit `commitState`
  (`not_committed` vs `unknown_commit`, read from SQLite in every error path) and the
  caller's `commandId` on every error. `lib/storage/fair-queue.js` schedules strict
  priority Stop > claim > intent > final > normal with a bounded aging bypass (one
  aged lower-class request per 4 priority dispatches), so a Stop waits for at most the
  in-flight transaction plus one bypass; depth, byte and age limits refuse excess
  work with `busy`, an oversized request with non-retryable `payload_too_large`.
  Payloads are snapshotted as strict JSON at enqueue. Worker loss rejects the
  in-flight command as `unknown_commit`, keeps the queue and restarts only after the
  old thread exited, with backoff, `maxStartAttempts` and a crash-loop breaker.
  Protocol: `lib/storage/worker-protocol.md`. Not wired into startup yet.

- **Storage command receipts and durable ACK.** `lib/storage/command-receipts.js`:
  `withReceipt()` wraps a worker command handler so its receipt
  `(datasetGeneration, commandId, requestDigest, result)` is written in the same
  transaction as the mutation; the same `commandId` with the same digest replays the
  stored result without running the handler, a different digest is `conflict`
  (`conflictKind: receipt_digest_mismatch`, decided by digest comparison). The digest
  is sha256 over the command name and key-order-independent canonical JSON.
  `executeCommand()` resolves `{ result, replayed }` only after COMMIT;
  `resolveUnknown()` reconciles an `unknown_commit` through a read-only receipt lookup
  (`committed` / `not_committed`) before any retry. A handler hitting `SQLITE_FULL`
  (and the other errors after which SQLite rolls back by itself) is now reported as
  `not_committed` with its mapped code instead of `unknown_commit`. Retry protocol:
  `lib/storage/receipts.md`. Not wired into startup yet; receipt retention is A3a.
  Storage handlers now get a guarded context (`lib/storage/handler-sql-guard.js`):
  transaction-control SQL is refused (`transaction_control`), nothing runs while no
  transaction is open (`no_transaction`), and `prepare` takes one statement, so a
  handler can no longer make a mutation durable without its receipt. Outcomes the
  receipt cannot decide (`handler_transaction`, `receipt_missing`) carry
  `reconcilable: false`; `resolveUnknown` and `executeCommand` refuse them
  (`not_reconcilable`) instead of answering `not_committed` or re-running. A COMMIT
  that fails after SQLite ended the transaction now recycles the worker (connection
  closed before the reply) so `resolveUnknown` reads the state after WAL recovery.
  A new host refuses to start (`busy`, `previous_worker_alive`) while a timed-out
  `close()` left a worker thread alive on the same database. Generator handlers are
  refused like async ones; golden digests pin `cretli-storage-receipt-v1`.
  `executeCommand` now marks its request `requireReceipt`, and the worker refuses a
  handler that is not receipt-wrapped before `BEGIN` (`receipt_required`,
  `not_committed`), so `receipt_missing` is prevented instead of only detected.
  `lib/storage/receipts.md` no longer claims a post-recycle `resolveUnknown` answer
  cannot change: it is authoritative only once the replacement connection read the
  receipt table, and an fsync failure at COMMIT remains an open edge.

- **Storage group commit.** `lib/storage/group-commit.js` (`createGroupCommitter`)
  buffers receipt commands and runs them as one worker transaction (new request
  kind `batch`, `host.commandBatch`) when the batch reaches 256 KiB or the oldest
  member waited 40 ms; Stop / claim / intent / final members flush at once. Each
  member keeps its own receipt and resolves only after the batch COMMIT. A member
  whose handler fails is rolled back to a worker-level savepoint and rejected alone;
  worker loss mid-batch rejects every member as `unknown_commit` for per-member
  `resolveUnknown`. A failed flush keeps the members (same `commandId`) and retries
  with backoff; the buffer is bounded (`busy` / `group_buffer`) and `close()` flushes
  or rejects deterministically. Semantics: `lib/storage/group-commit.md`. Not wired
  into any caller yet. Review fixes: a Stop / claim / intent / final member no longer
  waits behind an in-flight normal batch (a second, priority-only lane dispatches it
  at once, so normal traffic queued in the host cannot push it past 500 ms); a
  member that only misses the shared reply budget is deferred to the next batch
  instead of failing with `result_too_large`; batches never exceed `maxBatchBytes`
  (default member limit lowered to fit one batch); aged normal members are no longer
  starved by a priority stream; the default clock is monotonic; malformed replies and
  hostile rejections settle every member (`unknown_commit`) without unhandled
  rejections; `host.commandBatch` refuses member snapshots that are not one JSON
  object.

- **Voice control covers most of the app.** The voice assistant can now open panels
  (git, files, todo, tasks, logs, …), change theme/language/microphone, read
  notifications, Scout findings, connection/harness health and context usage, answer a
  pending permission request (allow once or reject — never "always"), and work with
  Todos, the Watcher and delegations (ready todos, status, start a todo, pause/resume the
  watcher, cancel a delegation). Starting a todo or cancelling a delegation needs a second
  spoken confirmation; plan approval remains UI-only. Tool schemas are a single registry
  shared by OpenAI and Gemini; the voice help list shows examples for every area. Schema
  size grew about 7% (prompt prefix about 10%) — see `docs/voice-control-coverage.md`
  (live accuracy/latency measurement is pending a human-run paid session).

- **Weekly pace in `model_pick`.** The picker compares weekly plan usage
  (`seven_day*`) with elapsed window time. A harness more than 10 pp above even
  burn gets a penalty scaled by model cost tier (expensive models avoided
  first, cheaper ones or another harness preferred); it is max-ed with the
  forecast penalty, capped at 0.5, and never rejects a sole candidate. Pace
  also orders candidates inside the score band, and the chosen pair's pace
  snapshot is shown on the delegation card. The snapshot is taken at pick time
  (the same `now`/plan-limits and the same +1 zeroing as the decision) and the
  card renders the level, cost factor, measurement time, measured/estimated
  basis, slack and the reason an ineligible window did not count. Follows
  `plan_window_enabled`.
- **`codex_review_sandbox` delegation setting and review-certification
  visibility.** The Codex review sandbox is now editable per workspace in
  Settings -> Delegations -> Review, and the Codex thread and the review
  certification gate read the same resolved delegation env so they cannot
  disagree. `harness_list`, the harness catalog and the Review subtab show
  per-harness review certification.

- **Codex reviews are certified.** Review delegations on Codex start the
  thread with the Codex `read-only` sandbox (a hard write block), so they no
  longer need `CRETLI_DELEGATION_REVIEW_ALLOW_UNCERTIFIED=1` and count like any
  certified review. The sandbox also blocks the review-verify runner, so the
  parent runs `delegation_verify`. `CRETLI_DELEGATION_CODEX_REVIEW_SANDBOX=0`
  restores the previous unsandboxed, uncertified behaviour.

- **Plan-window mode for `model_pick` (on by default).** Picks now prefer
  harnesses with spare 5h plan headroom (within-band tie-break) and exclude
  models whose weekly window (`seven_day*`) has at most 5% free. This changes
  default rotation. Settings → Delegations → Models: `plan_window_enabled` and
  `plan_window_hard_free_percent` (1-20, default 5); turning the mode off
  restores the legacy plan-limit penalties exactly. Delegation cards show the
  plan-headroom snapshot taken at start, even with a custom `pick_reason`.

- Global harness usage-limit reset notifications for Claude, Codex and other
  harnesses, with a Notifications setting, in-app notices and device push. Missed
  resets survive server restarts; estimated retry times are labelled explicitly.

- Internal orchestration takeover journal and boot recovery, controller/workflow
  transfer, conservative tree caps, and queued mailbox recipient CAS with a
  lock-time recipient check. Public surface: MCP tool `todo_takeover` (the name
  `orchestration_takeover` exceeds the 64-char bridge tool-name limit once
  encoded) and `POST /api/chats/:id/orchestration-takeover`.

- Delegation: automatic host verify after a completed implement/fix (`auto_after_implement`), `verify_pending` review start gate, and passed results inherited onto code reviews and their prompt. `CRETLI_AUTO_VERIFY_AFTER_IMPLEMENT=0` disables it.

- **More accurate Codex cache statistics.** Response ids deduplicate repeated
  notices, cache writes/reasoning and thread-wide counters are preserved, and
  Cretli instruction/tool fingerprints help explain changes. Idle gaps are
  labelled as correlations rather than proven expiry, highly cached smaller
  prompts no longer trigger cache-break warnings, and Codex shows unknown
  expiry instead of an unsupported five-minute countdown.

- **Shared harness context telemetry, starting with Codex.** Numeric context and
  cache readings persist with chat/run/model/workspace identity in a bounded
  instance-wide journal. Harness statistics show ledger input/cache totals and
  sampled context averages/peaks; context observations never add billable tokens.
  A filtered `/api/usage/context-samples` endpoint exposes the samples for later
  analysis. Final Codex turn usage now marks completed usage coverage.

- **Codex input cache.** Context details show cached input tokens, their share of
  the latest call and input outside cache. These counters persist with the
  context reading; cached tokens remain part of context occupancy.

- **Plan limits in context details.** Codex chats show remaining five-hour and
  weekly account quotas with renewal times in the context dialog. API-key mode
  and unavailable readings are shown explicitly.

- **Compact context details.** The dialog highlights measured occupancy with a
  progress bar, keeps measurement metadata and estimation methodology collapsed,
  and simplifies the table on phones. Its close action stays outside the
  scrolling content.

- **Saved Codex context breakdown.** Context details show estimates for recorded
  messages, instructions, skills, memory instructions, tool calls/results and
  visible reasoning alongside measured free space. Numeric snapshots persist in
  chat history and remain available without the native CLI log. Unreported
  tool schemas, agent definitions and compaction buffers remain unknown.

- **Measured Codex context.** The chat context meter reads the latest root-session
  CLI call and its reported context window, includes cached prompt tokens and
  generated output, and clears the measurement after compaction. Diagnostics
  restore the measurement on reconnect without using cumulative billing totals.

- **Codex plan limits.** Settings → Usage reads ChatGPT quota windows through
  Codex CLI without an inference turn, showing used/remaining percentages,
  reset times, credit balance and available limit resets. Reads share a
  one-minute cache and feed the existing plan-limit history.

- **Verify de-duplication and timeout budget.** Concurrent `runReviewVerify`
  calls for the same folder and ids share one run, `delegation_show` reports
  `verify_running` / `verify_recorded`, and the bridge gives `delegation_verify`
  a 60 s call budget. The refine skill promotes `idea` -> `ready` only without a
  status limit, documents the timeout recovery order and the `cursor` rule.
- **Compact TODO execution starts.** Direct executors and subtree/full
  orchestrators load the live paginated TODO instead of copying its body,
  plan and chat history into the first message. Direct starts use a dedicated
  executor protocol; orchestrators load the existing shared execution workflow.
  Already approved plans resume without another approval request; `doing`
  alone does not grant approval. TODO updates use MCP instead of a curl callback.
  Existing-chat continuations and parent `todo_show` responses now point to the
  server-resolved execution protocol instead of repeating its full workflow.
  Manual plan/code reviews load live paginated requirements and plans instead
  of copying saved material into their assignments. Older continuation messages
  retain their compact display.

- **Settings → Execution.** The default execution folder and the worktree
  layout moved out of the Workspace Watcher policy into a per-workspace store
  (`data/execution-settings.json`, `GET/PATCH /api/execution-settings`) read by
  both the Watcher and manual todo starts. Missing values are proposed from the
  repository; legacy `policy.worktree` / `policy.executionMode` still work as an
  alias.
- **Verify integration hints.** Equal-role chats now prefer the newest
  `linkedChatIds` entries, and the patch-path hint says the file may be gone.
  Patch-scope tests cover newline names and `a/`/`b/` directories.
- **Cheaper Verify integration prompts.** The search guidance is one compact
  sentence, and the builder supplies up to five unverified linked chat hints
  plus available checkpoint and patch paths under a 600-byte UTF-8 cap. Verify
  integration and smart merge share their common local-change and HEAD guards.

- **Smaller automatic merge and mailbox prompts.** Smart merge reads its staging
  scope from an atomic JSON sidecar derived from the verified patch, including
  rename/copy sources, modes, binary and empty files. Missing or mismatched
  artifacts use a documented worktree fallback; conflict hints are capped at
  50 paths. Branch merge asks Git for its informational stat. Matching final
  mailbox reports and saved-message assignments use paginated MCP pointers
  with attempt checks and inbox fallback. Existing commit, local-edit,
  callback and confirmation guards remain. See
  [the audit and fixture evidence](docs/automatic-action-prompts.md).

- **Slimmer start prompts.** The refine-plan child prompt is about a third of its
  former size (session id, split-assessment text, previous-chat list and loop
  paragraph removed; cooperation mode is always present; the exchange/collaborative
  procedure moved to the skill's `round-protocol.md`). The review prompt keeps the
  denied-shell rule only in the reviewer role instead of twice. Bare skill names
  such as `review` or `shell` in prose no longer pull the generic skill into a
  prompt; `@name` and "use the X skill" still do.

- **Delegation controller accessor.** New `lib/delegation-control.js`
  (`delegationController(row)`, `canChatControlDelegation`) separates the chat
  that controls a delegation (optional `controllerChatId`) from the historical
  `parentChatId`; rows without a controller behave exactly as before. Control
  paths (wait/ack/rate/cancel, workflow keys, queue, locks, idempotency replay,
  scope gates) use the accessor, and scope gates no longer return `NOT_FOUND`
  once the original parent chat is deleted. Helpers were renamed to
  `*ForController`. `tests/delegation-controller-guard.test.js` plus
  `config/delegation-controller-allowlist.json` keep every remaining
  `parentChatId` use classified (`--print-inventory` lists them). No takeover
  endpoint yet.

- **Cost-aware plan decomposition in Review and refine plan.** The planning
  agent now creates subtasks when their benefit outweighs repeated research,
  agent starts, reviews and integration, keeps cohesive work together, and
  asks plan reviewers to check for missing boundaries and excessive splitting.

- **Bounded reviewer wait and no re-check on unchanged material.** A reviewer
  run that exceeds its run deadline (`CRETLI_REVIEW_REVIEWER_WAIT_MS`, default
  the 20-minute review/fix limit, `0` disables) is cancelled and resolves the
  round to `unknown` / `reviewer_timeout` instead of holding it open. Starting
  the same reviewer again on unchanged code or an unchanged todo plan is refused
  with `review_recheck_no_material_change` (HTTP 409) unless `allow_recheck=true`
  is passed.

- **Experimental automatic leaf close (`CRETLI_TODO_LEAF_AUTO_CLOSE`, default
  off).** When enabled, a `doing` leaf moves to `done` after a fresh code-review
  PASS with satisfied verify, unless it awaits integration, is worktree-backed,
  has an active implement/fix, or holds an unconfirmed cancel. An unreadable
  worktree registry now refuses the close. With the flag off nothing changes.

- Workspace Watcher settings now expose the worktree dirty-tree start policy:
  block (default), last commit (HEAD), or a snapshot of current changes. New
  watcher worktrees honor the saved policy; existing worktree bases stay frozen.

- **Temporary startup-failure lockouts for harness/model pairs.** After a
  delegation executor dies before its first event (first-event `adapter_timeout`,
  not a post-start prompt idle timeout) or with `Transport not started`, the
  server records a picker lockout (`startup_failure`,
  default 2 h, `0` disables) scoped to the logical workspace (worktree
  execution folders map back to the todo workspace key). Provider usage-limit
  lockouts stay account-wide. A second startup failure within 24 h extends the
  block to 12 h; a later successful run on that pair clears only the startup
  lockout for that workspace. `model_pick` skips the pair and reports
  `startup-failure` with `lockout_reset_at`; explicit named `delegation_start`
  still proceeds with a warning. Delegated OpenCode runs use a separate
  first-event timeout (default 2 min); user chat OpenCode timeouts are unchanged.

- **Orchestrator leaf inference for `model_pick` and `delegation_start`.** When
  `leaf_id` / `todo_id` is omitted, the server infers the sole `doing` leaf under
  a todo root whose `orchestrator_chat_id` is the calling chat (`leaf_source=inferred`
  on pick records and start responses). Zero or multiple doing leaves yield
  `warning.leaf_id_missing` with candidates; explicit ids win and leaves outside
  the orchestrator subtree are rejected. The parent chat's linked todo id is not
  treated as an explicit leaf when inference is ambiguous. Disable with
  `CRETLI_ORCHESTRATOR_LEAF_INFERENCE=0`.

- **Per-leaf material checkpoints.** After an independent code review PASS and
  leaf `done`, the server records a worktree-only checkpoint commit on the
  prepared branch (or a project-mode path manifest without committing). Review,
  fix and verify prompts diff against the leaf base; `material_revision` and
  `todo_show` diagnostics are scoped to that base. Disable with
  `CRETLI_LEAF_MATERIAL_CHECKPOINT=0`.

- **Two-phase leaf code review (audit + closure).** Code reviews with
  `review_subject=code` and a leaf id run one scoped audit then closure rounds
  that re-check open findings only; `reviewMode` is stored on the delegation,
  workflow tracks audit/closure caps (`closure_rounds_exhausted`), closure picks
  prefer the audit reviewer, and prompts route `FOLLOW_UP` / `OUT_OF_SCOPE` to
  separate todos. Disable with `CRETLI_DELEGATION_CODE_REVIEW_PHASE=0`.

### Changed

- Manual code review task text derives the change set from the leaf material
  base (`git diff <base>`, including committed checkpoints) instead of plain
  `git status` / `git diff`, and ignores other tasks' uncommitted files.
- The plan-refine start prompt hands over the plan-reviewer session the server
  already opened. The todo "new chat" action is labelled "Executor" on a leaf
  (direct executor) and "Orchestrator" on a parent. `buildTodoAgentInitialPrompt`
  drops its unused `baseUrl` argument.
- **Minimum Node.js is now 22.16** (`engines` in `package.json`, test runner, docs; was 22.13).

### Fixed

- Automatic chat archiving now handles chats without an in-memory room after a
  server restart. Unfinished or recoverable runs in the durable registry still
  prevent archiving, as do unavailable adapters and unreadable recovery data.

- MCP `todo_update` with a changed plan now stales plan-reviewer sessions and
  resyncs the todo review snapshot (`plan-edit`), matching the REST and
  plan-sync paths, so a plan rewrite opens a new plan review round immediately.
- DeepSeek package updates now re-resolve the vendor's locked prerelease peer
  dependencies before installation, avoiding stale-lock `ERESOLVE` failures
  without bypassing peer checks. Failed resolution restores the original manifest
  and lockfile.

- **Browser self-origin WebSockets.** The `allowSelfOrigin` debug opt-in now
  permits Cretli chat connections through the default-deny Chromium resolver.
  WebSockets on Cretli hosts are checked against the current origin/port policy;
  other ports and revoked opt-ins stay blocked. Older system Chromium versions
  receive the `URL.parse` compatibility helper required by Playwright routing.
- **Workflow material revision.** A `workflow_update` without a resolvable
  material revision no longer clears the stored one, so `same_findings` is not
  tripped after a revision bump.
- TODO action errors now show their full message in a scrollable dialog instead
  of squeezing it into the status bar. Worktree preparation errors include the
  message, failed command and captured output in the same dialog.

- Manual TODO continuation releases completed, integrated descendant worktrees
  from live ownership without deleting their branches, files or evidence. A
  partially integrated tree can prepare a new root worktree; busy and unfinished
  descendants still block conflicting starts.

- **Claude context meter uses the window the SDK reports.** Opus 5.5 and
  Sonnet 5.5 run on a 1M-token window, but the meter divided by a fixed 200k and
  showed about five times too much (72.5% for a chat that was at 14.5%), which
  also raised the context warning far too early. The window now comes from the
  run report of the model that made the call, with 1M as the fallback for these
  two models. The value also includes the full output of the newest call and
  moves as soon as the next call starts.

- **Claude context meter reads the newest API call.** The ring shows that
  call's input and cache tokens against the model's window, updates live during
  a run and survives a reload. Sub-agent calls and run totals are not counted,
  and the label marks the value as measured, estimated or unknown. Small usage no
  longer rounds to 0%, and the ring shows "—" instead of "0" when there is no
  data.

- **Claude Sonnet 5.5 and Opus 5.5 stay unlocked.** They are overlaid on every
  Claude catalog source like Haiku 5.5, so they no longer vanish when the picker
  falls back to the session or alias list. Settings also keeps enabled models that
  are hidden by the search or missing from the current catalog, instead of
  dropping them on the next save.

- Plan refinement now prepares a revision-bound reviewer session through MCP
  after saving the plan and after each rewrite. Retries reuse the current
  session without clearing reports; earlier revisions remain stale.

- Plan review rounds now follow saved plan revisions: older FAIL reports no
  longer block fresh PASS reviews after a rewrite, and another edit makes the
  plan review stale. Approval and identical saves preserve the revision.
  Legacy plans use their existing update timestamp as a conservative baseline.
  The refine loop marks successfully reviewed ideas ready for human approval.

- A persisted conflicting verdict on an infrastructure-only review attempt now
  keeps todo review aggregation `unknown` instead of allowing a sibling PASS.

- **Recovery contract deferred adapters for Z.AI and MiMo.** The Z.AI and MiMo
  harnesses are now explicitly listed in `RECOVERY_DEFERRED_ADAPTERS` with
  deferral reasons (both hydrate the chat from history as plain user/assistant
  text, like OpenRouter, without a full tool-call/tool-result loop), the
  validation matrix covers 11 harnesses, and `docs/recovery-contract.md` was
  synced with contract revision `2026-10-08.3`.

- **Z.AI SDK worker startup.** Use the same Python executable for readiness
  checks and completions, including the managed SDK virtual environment, so a
  ready harness does not fail with `No module named 'zai'` on the first message.

- **New-chat harness selection.** Include Z.AI SDK in the initial harness list,
  keep a visible enabled choice when an inherited harness is unavailable, and
  hide favorite setups whose harness is absent from the picker.

- **Leaf material execution context and checkpoints.** Inherit-root trees now
  resolve worktree mode from the workspace watcher policy and live worktree
  records (explicit `project` on the root still wins). Worktree checkpoints
  reject non-`/todo/` branches and HEAD mismatches before `update-ref`/`reset`;
  project manifests hash symlinks and directories without EISDIR aborts and cap
  stored path counts via `CRETLI_LEAF_MATERIAL_MANIFEST_MAX_PATHS`. Partial
  worktree handoff paths appear in prompts and clear after a completed run;
  skipped prior siblings without a verified PASS checkpoint surface diagnostics.
- **Two-phase code review lifecycle.** Closure caps count credible rounds per
  material revision (fan-out and delegation retries no longer double-count),
  `resume_rounds` lifts `closure_rounds_exhausted`, start applies workflow
  resume before the code-review gate, infra/cancel outcomes skip audit/closure
  counters, closure without open findings stays in closure mode, non-P1
  `FOLLOW_UP` items reconcile to PASS server-side, and audit-reviewer sticky
  drops after an infra failure on the leaf.
- **Todo review fan-out after infra retry.** `evaluateRound` ignores
  infrastructure-only review attempts (structured errors or a `Transport not started`
  start error; a missing report alone is not infra and never hides a persisted FAIL/BLOCKED) when settling a round, so
  a usable replacement PASS is no longer downgraded to `unknown`/`no_verdict`
  because an earlier sibling died before producing a report.
- **Todo review deciding attempts.** Verify obligations and independence now
  ignore non-deciding infra siblings; persisted FAIL/BLOCKED on infra still
  blocks the round; `reviewers[]` still lists every fan-out participant.
- **Implement-verify gate catalog test under review-verify.** Gate tests use a
  dedicated temp git checkout for material revision instead of `process.cwd()`,
  so `node scripts/review-verify.js delegation-implement-verify-gate` passes
  when the runner isolates cwd.
- **Run deadline review/fix follow-ups.** Workflow history skips
  `run_deadline_exceeded` reviews for round and verdict inference; leaf
  `deadline_at` cancels no longer stamp `run_deadline_exceeded`; explore picks
  do not treat that interrupt as `infra_fail`.

### Changed

- **TODO execution guidance bounds fix/review loops.** Orchestrators now receive
  instructions to persist per-leaf findings and rounds, inspect progress at
  15/30-minute checkpoints, change strategy after repeated failures, and limit
  repeated verification. Fix executors receive the same stored findings as
  reviewers on start and retry. Review guidance distinguishes code inspection
  from host test execution; checkpoints do not automatically cancel runs.
- **TODO editor modal reworked for phones.** Overview / Plan / Notes / Chats /
  History / Settings tabs (edge-to-edge, horizontally scrollable), a compact state
  line (id + copy menu, integration, review, branch), attention banners only for
  blocked / recovery / awaiting integration, one integration card with collapsible
  proof details, unframed content, higher text contrast, equal-height action rows
  and an in-modal "Saving… / Saved" indicator. `cr-dialog` gains an opt-in `closable`
  close button.
- **TODO list is faster and easier to scan on mobile.** Finished trees start
  collapsed in a new workspace, `/api/todos` drops raw integration evidence while
  preserving complete editor history, and row marks are cached per list
  (was ~1.6 s of repeated scanning for 570 tasks), unchanged rows skip DOM writes,
  offscreen rows use `content-visibility`, and a refresh spinner plus placeholder
  rows show while the list loads.
- **MCP tool names fit the 64-character harness limit.** `watcher_recover_todo` is
  now `watcher_recover`, and the `browser_debugger_*` tools are `browser_dbg_*`
  (`state`, `stack`, `scopes`, `src`, `pause`, `resume`, `set_bp`, `del_bp`,
  `watch`). Old names still resolve through the legacy alias table.

### Added

- **SPA route navigation docs and Git worktrees E2E.** `docs/spa-route-navigation.md`
  documents RouteState v1, opaque `ws` / `folder` keys, route storage v1 and resource
  restore adapters (linked from `docs/ARCHITECTURE.md`). Playwright mock spec
  `tests/e2e/git-worktrees-route.spec.js` covers scoped `/git/worktrees` reload,
  `/git` ↔ `/git/worktrees` history, and direct links. Boot from an explicit
  `/git/worktrees` URL again paints the worktrees sub-view (storage fallback still
  normalizes Git to main).
- **SPA route acceptance Playwright matrix (leaf 6).** Shared E2E helpers in
  `tests/e2e/spa-route-helpers.js`; specs `spa-route-navigation`, `spa-route-two-tabs`,
  `spa-route-resources`, and `spa-route-shell-http` cover URL-vs-storage precedence,
  multi-tab folder isolation without global settings PATCH, resource restore notices,
  and shell/login/embed HTTP checks. `docs/spa-route-navigation.md` lists the full
  coverage matrix and remaining manual gaps (WS recovery, PWA push/offline, widget host).
- **Mistral Large is eligible for automatic delegation picks.** `mistral-large-*`
  ids resolve to a verified alias family, so `model_pick` can choose them for
  implement, fix and review on the `mistral` harness (read-only before execution, so
  review is allowed). The heuristic tier (cost 2, quality 3, speed 3) and the missing
  plan role are judgment calls that observed outcomes correct over time. The new
  policy version starts a fresh pick cohort. Ministral, Codestral and Medium stay
  unrecognized until verified.

- **Host verify before code review on each implement/fix.** The orchestrator
  prompt runs `delegation_verify` after every terminal implement or fix before
  review; failed verify blocks review starts for the same material
  (`verify_failed_before_review`, override `allow_verify_failed_review`). Verify
  works on implement/fix rows and records `material_revision` beside the result.

- **Implement `model_pick` respects leaf size for flash models.** Pass
  `leaf_id`/`todo_id` on implement picks: large stages (no file list, more than
  `CRETLI_LEAF_SIZE_MAX_FILES` paths, or a configured keyword) auto-exclude
  `*flash*` favorites; flash on a large leaf still needs an explicit
  `pick_reason`. When no non-flash implement candidate remains, the leaf is
  blocked with `no_non_flash_candidate`.

- **Server-enforced default delegation run deadlines.** Review/fix runs default to
  20 minutes and implement runs to 40 minutes from `startedAt`
  (`CRETLI_DELEGATION_RUN_DEADLINE_REVIEW_FIX_MS` /
  `CRETLI_DELEGATION_RUN_DEADLINE_IMPLEMENT_MS`, `0` disables). Explicit
  `deadline_at` on `workflow_update` or `delegation_start` overrides the default;
  exceed finishes as `interrupted` with `interrupt_code=run_deadline_exceeded`.
  TODO execution guidance documents hard limits and handoff after exceed.

- **`model_pick` implement/fix adaptive ranking.** Terminal completion rate and
  observed median duration (n≥10 by default) adjust the score; pairs below
  `adaptive.completionMinRate` are demoted unless `allow_low_completion=true`.
  `leaf_id`/`todo_id` enables sticky re-picks of the last completed implement/fix
  executor on that leaf. Thresholds live under `adaptive` in
  `data/model-role-profiles.json`.
- **`todo_integration` MCP tool.** Records TODO integration evidence from an
  agent (`confirm`, `invalidate`, `no_code`, `reject`); it never prepares, applies
  or merges a worktree. See `docs/todo-integration-contract.md`.
- **TODO list search and filter counts.** A title/ID search next to the filter, and
  per-row counts in the status / review / integration filter dropdown.
- **Workspace Watcher execution pools.** Separate optional worktree and project
  parallel limits, enforced across external agents and watcher cycles, with
  frozen cycle execution modes and pool counts/blockers in Settings and MCP.
- **Graceful delegation shutdown on server restart.** Active delegations are
  durably marked `interrupted` with `server_restart` during shutdown, with one
  retryable continuation and a parent history/mailbox notification. Restart
  requests are rejected with HTTP 409 while delegations are active unless
  `force` is explicitly used.

- **OpenCode approval advisor — settings, audit correlation, and advisory scope.**
  Settings → OpenCode adds `riskScope=advise_all` (advisory-only; no auto-approve)
  and opt-in `sendSensitiveCommand` (default false) with UI/docs on OpenCode-only
  scope, quota limits, and best-effort redaction. Audit JSONL now writes
  `advisor_assessment` separately from `human_permission_decision` (correlated by
  `requestId`); advisor wire policy version is `advisor-external-4`. Documented in
  `docs/APPROVAL-BROKER-PHASE-2.md`, `docs/approval-permission-hook.md`, and
  `SECURITY.md`.

- **Browser runtime documentation for Docker, limited egress and Termux.** New
  `docs/browser-runtime.md` states the Browser's real runtime dependency split
  (`playwright-core` is required, the Chromium binary never comes from `npm ci`), the
  executable-resolution order including `CRETLI_BROWSER_EXECUTABLE_PATH` and the system
  candidates, the closed `available` / `browser-unavailable` / `unsupported-platform`
  status vocabulary with the cause and the operator action for each, why the shipped
  image has no browser and runs as root (`CRETLI_BROWSER_ALLOW_NO_SANDBOX` is the only
  path to `--no-sandbox`, and it is never implicit), why `proxy` / `required` boundary
  modes refuse to start without `CRETLI_BROWSER_PROXY_SERVER` instead of falling back to
  direct egress, why an inherited container `HTTP(S)_PROXY` cannot widen Chromium's
  egress, and why Termux is `unsupported-platform` by design rather than a missing
  install. It documents `/api/browser/status` and `/api/browser/health` as the
  availability surfaces and repeats the `SECURITY.md` residual risk without claiming a
  complete SSRF or DNS boundary. Linked from `README.md`, `SECURITY.md` and
  `docs/INSTALL.md` (Docker and Termux). Guarded by
  `tests/browser-runtime-doc.test.js`, which re-runs every documented availability
  scenario against `detectBrowserRuntime()` and fails if the document quotes a status,
  env var, binary path or reason string the code no longer produces.
- **Backend code freshness: "backend changed since start — restart may be
  required".** A server left running for hours can be executing code older than
  `server.js` and `lib/`, and the symptoms then look like logic bugs;
  `serverInstanceToken` proved a restart happened, not that the code was current.
  At boot the process captures a content manifest of its own sources
  (`server.js` plus `.js` files under `lib/`, excluding `node_modules/`, `data/`,
  `public/`, `app_front/`) and an unref'd 60 s timer re-reads and re-hashes it
  (`lib/server-code-freshness.js` is a pure detector over an injected fs and clock;
  `lib/server-code-freshness-worker.js` runs it). Content hashes, not mtime, are
  the source of truth, so a touch, a formatter, a rolled-back or future mtime
  raises nothing, while a same-size edit with a preserved mtime, a deletion and a
  rename are detected; restoring the original content clears the flag without a
  restart. Each change set is one episode with a stable key (instance + change
  signature) published once to the notification centre, where dismissing it is the
  ack. `/api/health` (pre-auth) carries only the bare `backendCodeStale` flag; the
  changed-file count and `state` live in `codeFreshness` on the authorized
  `GET /api/diagnostics/server`, and neither ever exposes paths. An unreadable
  filesystem is `unknown` — no alarm, no exception, no zeroed-out count — and
  `unknown` drives no action. The Connection dialog shows a discreet row, and a
  stale backend is stamped on every Workspace Watcher decision log line ("Why?").
  Covered by `tests/server-code-freshness.test.js` and
  `tests/server-code-freshness-api.test.js`.

- **Workspace quick menu: branch badge, branch switch and an active-workspace
  chat filter.** The header gains a compact chip with the branch of the active
  workspace folder (`workspaceBranchBadge.js`; hidden when it would duplicate
  the execution badge, shows the short hash on a detached HEAD). The chip opens
  the workspace popover that used to hang off the hidden fallback trigger: the
  workspace list stays in its `role=listbox`, while a new *Branch* section
  (outside the listbox) lists local branches via the new
  `GET /api/git/branches` (`for-each-ref`, with `normalizeGitArg`-rejected
  names rendered disabled), creates branches with `switch-new` and confirms
  before switching on a dirty tree. Switching is guarded server-side: while
  any chat run, delegation slot or watcher cycle is live in the repository's
  main working tree, `POST /api/git/run` refuses `switch`/`switch-new` with
  `workspace_busy` (`lib/git-switch-guard.js`); the client-side confirmation is
  only UX. The popover also carries the per-browser *"Show chats for the active
  workspace only"* sidebar filter (`sidebarOnlyActiveFilter.js`), which is
  suspended during a search, keys groups by their preferred folder (clones
  resolve their own folder) and falls back to showing all workspaces with a
  hint when the active folder is not in the catalog. Covered by
  `tests/git-switch-guard.test.js`, `tests/git-routes-branches.test.js`,
  `tests/sidebar-only-active-filter.test.js`,
  `tests/workspace-branch-view.test.js` and
  `tests/workspace-branch-placement.test.js`.

- **Release a frozen worktree back to project mode.** `todo_start` with
  `execution_mode=project` used to be silently overridden by an existing live
  worktree. It now fails with a 409 (`todo.worktreeFrozen`) unless
  `release_worktree=true` is passed; the release closes the worktree record
  (`releasedAt`, directory and branch stay on disk), refuses while a chat of the
  tree has a live run, re-points the linked chat to the project folder and sets
  the root `executionMode` to `project`. A later worktree-mode start re-adopts
  the released worktree.

- **Explicit review status on todos (`todo.review`).** The server now persists
  per todo, per subject (`code`/`plan`), who reviewed it, with which model, how
  independent the reviewer was, whether verify was satisfied and whether the
  review is still current, and shows it as a badge in the Todo panel and in
  `todo_show`/`todo_list` (with a `review` filter). The field is server-written
  only; REST/MCP patches carrying it are rejected, and `manual` is reachable only
  from a human accept in the UI. Limits: freshness only detects an implement/fix
  queued or started after the review (not outside edits or plan edits), retention
  can turn old evidence into `unknown`, and Scout is not part of it. The
  `acceptedByReview` metric already existed; only the "done after review" rule
  was prompt-only. **Metric change:** `manualAccepted` now counts only human
  acceptances, so agent `accepted` acknowledgements no longer count and the value
  can drop. Existing leaves can be filled in once with
  `node scripts/backfill-todo-review.js --workspace DIR` (dry-run by default;
  `--apply` backs up the todos document, restore it to roll back). See
  `docs/todo-review-contract.md`.

- **Usage/model-pick acceptance conformance suite and rollout guide.** A frozen
  fixture with one cutoff now drives ten mandatory conformance scenarios across
  three suites: `tests/usage-acceptance-usage.test.js` (version stamps and the
  production Claude/CodeBuddy/OpenRouter adapter boundary, dedup/crash recovery,
  snapshots/late usage/retention), `tests/usage-acceptance-decisions.test.js`
  (parent/child coverage, `pick_id` lifecycle, cycle acceptance and
  cost-per-accepted) and `tests/usage-acceptance-policy.test.js` (roles,
  controlled exploration, shadow parity/overhead, API/UI/CSV windows). The
  conformance report and evidence map live in
  `docs/usage-acceptance-report.md`; `docs/usage-rollout.md` documents the
  staged rollout and rollback contract (exploration stays dry-run/OFF, shadow
  is never auto-promoted, backfill only after a verified dry-run on a copy, all
  stored versions stay readable after a flag rollback).

- **Usage telemetry: retention, optional alerts and documentation.** The
  usage journal under `data/usage/` now has configurable retention (default 90
  days): `pruneUsageJournal` deletes only stale `YYYY-MM-DD.jsonl` day files,
  while ledger identity keys keep their 30-day floor. Retention runs at server
  startup and every six hours, and alerts are polled every five minutes.
  Settings → Usage gains a *Telemetry & retention*
  panel with the retention window, the `data/usage/` size and three alert
  channels — plan window above a configurable percentage, harness lockout, and
  daily/monthly USD budget — all **off by default**, throttled to at most once
  per period, and delivered through the existing Web Push and in-app
  notification centre. New `GET/POST /api/usage/settings`. `docs/usage-telemetry.md`
  documents the event schema, endpoints, privacy guarantees, retention/alerts
  and the step-by-step harness onboarding. Covered by
  `tests/usage-retention.test.js`, `tests/usage-alerts.test.js`,
  `tests/usage-settings.test.js`, `tests/usage-settings-routes.test.js` and
  `tests/usage-privacy.test.js`.

- **Opt-in cap on live OpenCode instances.** `CRETLI_OPENCODE_MAX_INSTANCES` or
  the `opencodeMaxInstances` setting caps simultaneously live `opencode serve`
  processes. Empty/`0`/invalid means no limit, so the default behaviour is
  unchanged. At the cap Cretli first closes the least-recently-used idle
  instance (`refCount === 0`); when every instance is busy the new chat is
  refused with the readable `opencode_instance_limit` code instead of killing
  active work, and the per-chat instance isolation is untouched. Delegation
  children can opt into a shorter idle window with
  `CRETLI_OPENCODE_DELEGATION_IDLE_MS`. `GET /api/diagnostics/server` reports
  `opencode: { live, pending, limit }`. Covered by
  `tests/opencode-instance-limit.test.js` and
  `tests/health-opencode-stats.test.js`.

- **Integrate a worktree from the Todo row menu.** The `⋮` menu of any node of a
  worktree tree now offers *Integrate with workspace*: it prepares the diff when
  needed and applies it to the logical working tree through the same guarded
  three-way merge the integration panel uses. Nothing is committed, pushed or
  merged at the Git level, a conflict is reported with the exact conflicting paths
  before any file is touched, and the task keeps its confirm/reject decision.
  `POST /api/todos/:id/integration` accepts `action=merge`, and every integration
  action now resolves the worktree owner from any node of the tree (Watcher keys
  the claimed leaf, manual starts key the root), so a tree closed as `done`
  without integration is no longer stranded. `GET /api/todos` reports a per-item
  `worktree` summary. Covered by `tests/todo-manual-worktree.test.js`.

- **Explicit worktree starts from dirty workspaces.** `block` remains the
  default; manual Todo starts can choose HEAD (with skipped paths shown) or a
  snapshot of tracked and untracked non-ignored changes. Snapshots use a
  temporary Git index, are pinned to a Cretli ref, and retain their base across
  retries. The integration panel can apply the reviewed patch with a guarded
  three-way merge that keeps the user's index unchanged. Cleanup removes the
  snapshot ref. Covered by `tests/worktree-manager.test.js` and
  `tests/workspace-watcher-integration.test.js`.

- **Machine-level memory and orphan safety net.** `scripts/memory-orphan-monitor.js`
  (run by a systemd timer or cron, about once a minute, outside the server so it
  survives a server kill) is read-only — it never signals a process. It alarms on
  low `MemAvailable` (critical/warning thresholds), swap pressure (used over half
  or a fast rise), orphaned `opencode serve` processes whose registry owner PID
  **and** `/proc` start time are dead (never `PPID == 1`, so WSL Relay
  re-parenting is handled), a high total OpenCode count, duplicate webpack
  watchers per project + config realpath, and new earlyoom kill events read with
  a journald cursor. Alarms go to `data/memory-monitor-alerts-YYYY-MM-DD.jsonl`;
  one alarm per episode is written and the server publishes them into the
  notification centre on start and every minute, so an alarm written while the
  server was down is visible after the next start. Thresholds are configurable
  through `CRETLI_MEMORY_MONITOR_*` variables; example units live next to
  `systemd/cretli.service.example`. Covered by `tests/memory-monitor.test.js`.

### Changed

- **In-process webpack HMR is opt-in.** `npm start` no longer mounts the
  `webpack-dev-middleware` compiler inside `server.js`; the default dev path is
  the external `npm run watch:front` CLI watcher plus the PWA update banner
  (which polls `/api/health` `frontAssetVersion`). Enable HMR only with
  `CRETLI_FRONT_HMR=1` (legacy `CURSOR_REMOTE_FRONT_HMR`, or `npm run start:hmr`).
  A 5-minute isolated measurement showed server RSS at ~164 MB with HMR off vs
  ~696 MB with HMR on. The dist watcher behind `/ws-front-build` is now on by
  default (`CRETLI_FRONT_HOT_FALLBACK=0` disables). `lib/front-hmr.js` and the two
  dev middlewares stay for a trial period before removal. Covered by
  `tests/front-hmr-mode.test.js` and `tests/front-hmr-default-off.test.js`.

- **Mistral harness** (`agentTransport: mistral`): chats through the Mistral API via the
  optional `@mistralai/mistralai` SDK with the shared host tool loop, Plan/Ask/Review
  tool gating, `GET /api/mistral/status` and `/api/mistral/models`, key and base URL
  from `MISTRAL_API_KEY` / `MISTRAL_BASE_URL` or Settings, default model
  `mistral-medium-latest`. Setup: `docs/mistral/SETUP.md`.

### Fixed

- **TODO filter counts and editor history.** Status filter counts now match
  the selected root subtrees, and list responses preserve complete changelog
  text for the editor History tab.

- **Built-in tool loop no longer sends a provider-invalid message order.** Once a
  conversation passed the 80-message budget, the trim kept the newest messages by
  counting only, so the cut could land between an assistant message that
  requested tool calls and the tool results answering it. The request then began
  with a `tool` message right after the `system` prompt, which Mistral rejects
  with `400 invalid_request_message_order` ("Unexpected role 'tool' after role
  'system'"), and every later prompt in that chat failed the same way because the
  trimmed array is written back to the room. Trimming now keeps whole tool-call
  units, drops tool results whose call was trimmed away, and hoists system
  messages (including the iteration-limit pause note) to the front, for every
  harness on the shared loop (Mistral and OpenRouter). Covered by
  `tests/llm-tool-loop.test.js`.

- **Todo: "Continue in a new chat" on a worktree tree no longer leaves an empty
  chat.** A tree whose worktree was already prepared answered the start
  synchronously but still re-ran the worktree prepare command (for example
  `npm ci`) on every start. The request outlived the client timeout, the Todo
  panel reported a failure, and the server then created an orchestrator chat
  that never received its start prompt. An already prepared, active worktree is
  now only verified against Git and reused, so its dependencies are not
  reinstalled under chats still running in it. The MCP tool `todo_start` gains
  `force_new` for the same action. Covered by
  `tests/todo-manual-worktree.test.js`.

- **Mistral favorites are start-eligible for delegation.** `model_list("mistral",
  enabled_only=true)` returned nothing when the enabled models came from the
  live vendor catalog (ids absent from the static fallback) and no catalog
  snapshot existed, so `model_pick` and `delegation_start` could never choose
  Mistral. Enabled ids are now merged into the catalog, as for Claude. Covered
  by `tests/harness-catalog.test.js`.

- **Built-in tool loop no longer commits other repositories.** A Mistral chat asked
  to commit "all local changes" walked sibling checkouts by absolute path and
  committed and pushed them, because nothing tied the request to the chat
  workspace. The system prompt now names the workspace root and scopes
  commit/push requests to it, shared Cursor rules are framed as conventions
  whose projects are not part of the workspace, and the shell tool refuses git
  mutations aimed at a repository outside the workspace
  (`lib/agent-harness/foreign-repo-guard.ts`; opt out with
  `CRETLI_ALLOW_FOREIGN_REPO_GIT=1`). Covered by `tests/tool-executor.test.js`.

- **No harness, MCP or PTY child is left behind after a server kill.** Beyond
  OpenCode, the server now owns every long-lived child in a single registry
  (`data/child-processes.json`): PTY sessions (terminal, task runs, agent runs,
  the front-build watch), MCP stdio bridges, review-verify test runners and the
  harness CLI children discovered under the server. Phase 1 of the shutdown
  handler SIGTERMs them synchronously and phase 2 escalates survivors to SIGKILL;
  after a `SIGKILL`/earlyoom the next start sweeps the registry and kills only
  orphans whose recorded owner is dead and whose `/proc/<pid>/stat` start time
  still matches, so a recycled PID is never touched. The deliberately detached
  restart helper is excluded by cmdline. Harness CLI and long-lived tool-shell
  children are registered at `spawn` time (not only on the 20 s discovery tick);
  phase 2 no longer sends a second SIGTERM after phase 1; orphan sweeps respect a
  total time budget. Verified in `tests/child-process-registry.test.js`; the spawn
  inventory lives in `docs/ARCHITECTURE.md` § Child process lifecycle.

- **OpenCode is stopped at the start of shutdown.** `kill <pid>` now SIGTERMs
  every owned `opencode serve` process group from the first, synchronous step of
  the `SIGTERM`/`SIGINT` handler (and from the production fatal paths), without
  waiting for the browser/delegation teardown that used to run first. A bounded
  second phase waits ~1.2 s, escalates survivors to SIGKILL and persists the
  result; a start still in flight closes the instance it spawned instead of
  publishing it after the map was drained. New chat runs and delegations are
  refused from the same first step. `scripts/task-restart-server.sh` now waits
  5 s before `kill -9`, above the worst-case escalation budget, so a dev restart
  no longer orphans OpenCode. Documented in `docs/TROUBLESHOOTING.md` §6.

- A worktree-mode start no longer dead-ends when the worktree layout was never
  configured. Both the manual Todo start and the autopilot cycle now **derive the
  layout from the workspace suggestion and persist it** before creating the
  worktree (`ensureWorktreeLayoutForStart`), so the per-workspace settings form
  is an optional override instead of a gate the operator has to find first. A
  workspace without a Git repository has no suggestion and keeps the existing
  fail-closed refusal. `prepareCommand` is still never invented. Covered by
  `tests/workspace-watcher-worktree.test.js`,
  `tests/todo-manual-worktree.test.js` and
  `tests/execution-settings-suggest.test.js`.

### Added

- **Worktree marker in the sidebar**: chats whose task tree currently owns a live
  worktree show a compact `Worktree` badge next to the `Todo` badge, so it is
  obvious which conversations run in an isolated directory. `GET /api/chats`
  reads the worktree registry once and annotates those rows (`onWorktree`), the
  runtime list reconcile and the cold-start boot cache preserve the flag, and the
  sidebar/repaint signatures react to it, so the badge clears as soon as the
  worktree is cleaned. Covered by `tests/chat-list-worktree-badge.test.js`.

- Workspace Watcher **worktree layout settings**: Settings → Workspace Watcher →
  Settings → *Execution folder (worktree)* now exposes the policy default
  (`executionMode`), the absolute worktree root, namespace, branch/directory
  prefixes and the prepare argv (one argument per line; a shell string is
  refused). The form mirrors the server fail-closed validation, so a `worktree`
  default or a partially filled layout cannot be saved until it is complete and
  safe. Empty fields are prefilled with a **server-computed suggestion** derived
  from the workspace itself (`GET /api/workspace-watcher?suggest=1`): an absolute
  root outside the Git repository (`<parent>/.cretli-worktrees`), a namespace
  from the repository folder name, the matching branch/directory prefixes and a
  prepare argv from the lockfile that is actually present (`pnpm-lock.yaml`,
  `yarn.lock`, `package-lock.json`, …); a stored value always wins over the
  suggestion. The server also **backfills a missing layout on save** when the
  patch turns worktree mode on, so enabling it is a one-click action instead of
  inventing paths (`prepareCommand` is never invented and stays as sent).
  Previously the layout was only writable through the `watcher_set`
  MCP policy patch, so choosing `worktree` on a todo failed with
  "Watcher policy has no worktree layout" with no in-product way to fix it.
  Covered by `tests/execution-settings-suggest.test.js` and
  `tests/workspace-watcher-settings-ui.test.js`; documented in
  `docs/workspace-watcher.md`.

- Manual TODO runs in **worktree** mode: starting a todo tree by hand from the
  Todo panel now creates/reuses ONE worktree keyed by the tree **root** and
  freezes it as `executionFolder` on every chat of the tree, so delegated
  implement/fix children inherit it and the per-folder write lock no longer
  collides with another tree in the main folder. The requested leaf's
  `executionMode` is ignored for manual starts (root override, else policy
  default); the Watcher keeps its leaf keying and mixing the two is refused with
  HTTP 409. A long prepare answers `202 {state:'preparing'}` and the UI polls
  `GET /api/todos/:id/start-agent/status`. Manual root integration adds an
  explicit `action=prepare` (honest `manual` evidence) beside `confirm`/`reject`.
  Covered by `tests/todo-manual-worktree.test.js`; documented in
  `docs/todo-worktree-contract.md` and `docs/workspace-watcher.md`.

- Browser for runs with no open chat UI: a Watcher/autopilot cycle, a
  delegation, or a chat after a restart now uses a reserved **system owner**
  (`BROWSER_SYSTEM_OWNER_ID`) with its own Chromium context instead of failing
  with `OUT_OF_SCOPE` or borrowing the last login session. The owner is live
  only — attached signed-in sockets register and release it on connect/close —
  so a UI-less run never inherits a user's cookies or session, and the system
  session stays invisible and unreachable from every login session. Documented
  in `SECURITY.md` and `docs/MULTI-INSTANCE.md`, covered by
  `tests/mcp-browser-tools.test.js`.

- TODO status icons match the sidebar: a cog spins only for live agent work,
  including descendants; input waits show a pause and idle tasks keep static icons.

- Shared **scoring/usage fact schema** (`lib/model-facts/`): a versioned fact
  record (`actual`/`estimate`/`plan_usage`/`benchmark`, `source`,
  `source_class`, `source_version`, `observed_at`/`fetched_at`, `confidence`),
  the `api_metered`/`subscription_quota`/`local`/`unknown` billing classes and an
  exact `(harness, model, variant) → provider endpoint + external model id`
  identity registry. Only an exact alias match is ranking-eligible; an unmatched
  or conflicting alias is dropped before precedence, the same model on two
  harnesses stays two pairs, and Settings favorites remain the candidate gate.
  Cost precedence is provider actual > ledger estimate > endpoint catalog
  (`api_metered` only) > heuristic; `plan_usage` is never converted to USD.
  Documented in `docs/model-scoring-facts.md`, contract test
  `tests/model-fact-schema.test.js`.

- Local **model+harness telemetry** (`lib/model-facts/telemetry.ts`, stage 2 of
  the same plan): disjoint cache read/write token facts (no double counting with
  uncached input), a USD fact that carries only a value the ledger already
  produced and only for a matched `api_metered` pair (subscription/local/unknown
  get no USD, not USD 0; OpenRouter endpoint prices never charge a subscription),
  a `plan_usage` fact plus an explicit `limit_ref` back to the plan-limit /
  lockout reading, and a quality record that keeps infra/quota failures out of
  the quality denominator. The existing `n/(n+10)` shrink weight (with `n` the
  full task counter, infra/quota failures included, exactly `row.n` in
  `lib/model-role-profiles.js`), the infra prior and the implement stats for fix
  are preserved (parity-tested), and review quality stays out of ranking.
  Documented in `docs/model-scoring-facts.md`, contract test
  `tests/model-fact-telemetry.test.js`.

- OpenRouter **endpoint pricing cache** (`lib/openrouter/openrouter-pricing-cache.js`,
  stage 3 of the same plan): the existing `GET /api/v1/models` fetcher (still the
  only OpenRouter HTTP client) keeps the published per-model `pricing` object and
  persists the last good catalog under `data/`. A live 429/5xx/timeout, a network
  error or an empty list serves that last good copy with an explicit `stale: true`
  marker and a warning instead of an empty list, and a hanging refresh is bounded
  by the request timeout. After the in-memory TTL the stale copy is served
  immediately while revalidation runs in the background (stale-while-revalidate).
  `model_pick` reads prices locally and synchronously through
  `getOpenRouterEndpointPricing(exactModelId, { dataDir })` — no network, no await,
  exact case-sensitive OpenRouter id match, no substring/fuzzy join. Every value
  carries `source: openrouter-catalog`, `source_class: endpoint_catalog`,
  `kind: estimate`, `billing_class: api_metered`, `source_version`,
  `fetched_at`/`observed_at` and an attribution note stating these are endpoint
  prices, not a direct provider API price or a subscription charge. Artificial
  Analysis and SWE-rebench/Terminal-Bench/SWE-bench snapshots stay deferred.
  Covered by `tests/openrouter-pricing-cache.test.js`; documented in
  `docs/model-scoring-facts.md`.

- Explainable **shadow scoring** for `model_pick` (`lib/model-pick-shadow.js` +
  `lib/model-pick-shadow-gates.js`, stage 4 of the same plan): every pick now
  also produces `shadow_top`, a per-candidate `explanation` (identity
  `alias_status`/`provider`/`external_model_id`, price `kind`/`source`/
  `source_class`/`billing_class`/`fetched_at` and age, and each cost/time nudge)
  and an `agreement` record. The observer is **additive only**: it consumes the
  exact candidate set and the already-blended local observed statistics, makes
  zero network requests, and never changes `pick`/`picks`/`candidates`. An
  unmatched identity is neutral; an API price may move a cost score only for a
  fresh `api_metered` pair (subscription/local/unknown never do); review quality
  never uses the verdict pass rate. Comparisons persist to
  `data/model-pick-shadow-comparisons.json` with per-role agreement counters and
  stop flags (review agreement below 70% or a review pass-rate influence in the
  score). The rollout gate (Wilson lower bound of the pass-rate difference,
  infra-fail and USD/success thresholds, minimum 14 days / 200 calls / 20 decided
  cycles) is implemented and tested but **dormant**: `promotion` defaults to
  `false`, so the observed selection is unchanged. Covered by
  `tests/model-pick-shadow.test.js`; documented in `docs/model-scoring-facts.md`
  §11.

- Claude harness lists **Claude Haiku 5.5** (`claude-haiku-5-5`, with the usual
  effort variants). The model is overlaid on every catalog source, so it stays
  selectable while the bundled Claude Code CLI still resolves the `haiku` alias
  to an older release. Usage estimates include its lower Haiku 5.5 rates and the
  context meter reports 200k tokens for the Claude 5 generation.

- Workspace Watcher classifies every `doing` todo as `active`, `dependency`,
  `user_action`, `recoverable` or `unknown` with its evidence
  (`snapshot.doingStates` / `snapshot.recovery`). The existing claim reconcile
  now also releases an unclaimed `doing` leaf in autopilot when its executor
  chat is confirmed gone or idle and archived; unknown liveness, a missing
  execution identity or an expired claim lease never auto-recovers. Claims
  store a durable `execution` identity (attempt/fencing id, cycle id, todo
  revision), a replayed claim is idempotent, and a late release from an older
  attempt can no longer free a newer one. Unknown rows escalate to the operator
  in `observe` and `autopilot` after six heartbeat observations (~30s); `off`
  does not escalate on heartbeat; `paused`/`stopReason` suppress notify while
  quiet hours and cycle budget do not. Observe reports only; unclaimed release
  stays autopilot-only. Manual and autopilot recovery share
  `POST /api/workspace-watcher/todos/:id/recover` / MCP `watcher_recover_todo`.
  `policy.recoverIdleOpenChat` optionally treats idle open executor chats as
  recoverable; Todo **Why?** and the task editor show recovery state and evidence.

- Browser `required` network boundary now gates on a working proxy instead of a
  configured URL: before creating a session the server runs a bounded TCP
  reachability probe against `CRETLI_BROWSER_PROXY_SERVER` and refuses to start
  (`browser-unavailable`, naming the proxy and reason) when it does not answer.
  `proxy` only records a warning and still starts, `mvp-defense-in-depth` never
  probes, and the last result is exposed as
  `runtime.networkBoundary.proxyHealth` on `/api/browser/status`.

- Cursor SDK (`@cursor/sdk` ≥ 1.0.37): **steer** injects user text into a live
  local run (`Run.steer`, WS `steer` / `sdkSteerAck` / `sdkSteerError`); busy
  sends try steer first, then queue. **Background subagents** keep the room on
  the same run until follow-up work settles (`sdkBackgroundWork`). **MCP tool
  annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) on page, chat-host and browser custom tools. **Custom system
  prompt** (Settings + per-chat override, local agents only): `systemPrompt` on
  create/resume with project `settingSources`; unauthorized accounts get a
  one-time drop + retry without mutating saved settings. `confirm_steering` is
  folded into `revert_to_followup`.

- Notifications now include a separate **New chat created** event. A push (and
  the optional in-app signal) is emitted from the single chat-creation path, so
  a chat started by a user, a delegation, a todo/Scout run or the watcher
  notifies the other devices. It has its own toggle in
  Settings → App → Notifications → Events and follows the chat/subchat profiles;
  temporary internal fork chats (title/summary) stay silent.

- `browser_input` can now drive the common page controls, not just clicks and
  typing: new kinds `select` (`value` / `optionLabel` / `optionIndex`), `check`,
  `uncheck`, `hover`, `drag` (a separate `toSelector` / `toRole`+`toName` /
  `toText` / `toLabel` / `toPlaceholder` destination — a missing one is a 400,
  never a drop onto the source), `upload` (server-side paths that must stay
  inside the workspace root after realpath, so `..`, outside paths and symlink
  escapes are rejected) and a bounded `wait` (`selector`+`state`, `text`,
  `loadState` including network-idle, or `url`; no script evaluation). Every
  locator kind accepts `nth` (alias `index`, matching what `browser_elements`
  returns) to act on one specific match instead of always the first, `key`
  typing takes a clamped `delay`, `browser_navigate` takes an optional
  `waitUntil`, and the MCP `browser_input` `event` schema now lists every kind
  and field so schema-driven harnesses can discover them.

- Notifications now have separate chat and subchat profiles with independent
  in-app sound, volume, vibration patterns and push vibration, available in
  Settings → App → Notifications. Each profile can
  be previewed; existing shared preferences are preserved on upgrade. Custom
  sounds play in the open app, while background push uses the system sound.

- Automatic chat archiving is configurable in Settings → Chat & agents →
  General: an opt-in toggle plus an idle window as a number and unit
  (minutes / hours / days; default 30 days, range one minute to 365 days). The
  server sweeps idle chats every minute through the shared `canArchive` gate,
  so pinned chats, chats with a live run and chats with a running delegated
  child are never archived; a family is archived children-before-parent and can
  be restored from the sidebar.

- The sidebar chat row now shows an animated auto-archive countdown once an idle
  chat enters the last part of its archive window: a pulsing clock and the
  remaining time (`2d4h`, `45m`) replace the idle status chip, switch to the
  warning tone for the final stretch, and a tooltip names the deadline. The
  countdown is an estimate (the server re-checks pins and liveness at sweep
  time) and is hidden for pinned chats, chats with a live run and chats in the
  archive.

- Workspace Watcher failure backoff can be released in one click from where it
  blocks: the Monitoring alert and the cycle-schedule card's blocked line
  (Settings tab) now carry a "Clear backoff and failures" action, alongside the
  existing button in the Actions tab. It sends the same
  `{ failures: {}, backoffUntil: '' }` PATCH.

- Recovery registry (leaf R3) gains a durable, cross-process owner lease with
  generation fencing: `lib/recovery/recovery-owner-lease.js` provides
  `acquireRecoveryOwnerLease` (create / renew / takeover / `owner_held`),
  `renewRecoveryOwnerLease`, `getRecoveryOwnerLease`,
  `checkRecoveryOwnerFence` (rejects callbacks from before a takeover) and
  `releaseRecoveryOwnerLease` (a stale token cannot remove or steal the lease).
  The recovery SQLite store migrates to schema version 2 with the singleton
  `recovery_owner_lease` table. `serverInstanceToken` is explicitly not a lock
  or a fencing token. No runtime wiring and no recovery policy in this leaf.

- Recovery registry (leaf R5) gains a launch/finish lifecycle layer on the R2–R4
  primitives: `lib/recovery/recovery-lifecycle.js` provides `beginRunLaunch`
  (persists the run intent — and durably queues an approved prompt — *before* the
  caller may start an executor, blocking the launch with `launch_blocked` on any
  persistence failure), `recordExecutorAck` (an `accepted` state only from an
  executor `source`, via a CAS `starting → running`), `markAcceptanceUnconfirmed`
  (an explicit `unconfirmed` state that keeps the run `starting`), `finishRun`
  (a terminal state only with a terminal `proof`, else `terminal_proof_required`,
  with the server outranking the agent report), `canAutoRelaunch` (the gate that
  denies any automatic relaunch without an acceptance proof, whatever the adapter
  decision), plus `attachHistoryRef` and the pure `buildUsageIdentity` mapper that
  feeds `buildLogicalUsageIdentity` a `durable_sequence` identity. Acceptance,
  terminal proof and the history reference are stored on the run JSON via
  `transitionRun(..., patch)`, so there are no new tables and no store schema
  bump. No runtime wiring in this leaf.

- Chat message headers and status timestamps show "yesterday" for the previous
  local calendar day and a `DD-MM-YYYY` date for other days, alongside the time.

- Workspace Watcher shows a cycle schedule like Scout: `GET
  /api/workspace-watcher` now carries a derived `schedule` block
  (`lastCycleAt`, `nextCycleAt`, today's cycle budget, running slots and the
  live `blockedReason`), computed by `computeWatcherSchedule()` from the same
  gates the heartbeat applies (cooldown, failure backoff, quiet hours, daily
  budget). Settings → Workspace Watcher → Settings opens with a per-second
  countdown to the next cycle, the last cycle and the current blocker, and the
  Status card gains a matching "next cycle" line.

- Archiving a chat now opens a confirmation dialog first: it shows how many
  chats the cascade will archive together with the clicked chat's related
  subchats and offers a "Don't ask again" checkbox that suppresses later
  prompts (persisted per device). Programmatic archives (voice, harness switch,
  watcher/Scout) stay prompt-free; the settled-subchats group keeps its
  existing bulk confirmation.

- Archived chats now expose a trash action in the sidebar: it permanently
  deletes the chat through the existing delete flow (confirmation modal with
  the "don't ask again" preference) straight from the archive section, without
  restoring it first.

- Sidebar "Workspace" section header can expand to every workspace ("Show all
  workspaces", persisted per device): each workspace group gets its own watcher
  switch, so a watcher can be enabled for a workspace that never had one. With
  the toggle off the section lists only enabled watchers; disabled-but-pinned
  workspaces reappear in the "show all" view so their switch can turn them back
  on.

- Sidebar "Workspace" section toggles: a master switch in the section header
  drives the server-wide watcher start gate (`startsEnabled`, i.e. off for every
  workspace), and every pinned workspace gets its own switch that flips that
  workspace between `autopilot` and `off`. Disabled-but-pinned workspaces stay in
  the `agentPresence` payload (without a header badge) so the sidebar row and its
  switch survive and can turn the watcher back on.

- Built-in Browser for every harness: the `browser_*` tools (`browser_open`,
  `browser_sessions`, `browser_tabs`, `browser_screenshot`, `browser_dom`,
  `browser_elements`, `browser_console`, `browser_network`, `browser_navigate`,
  `browser_input`) are
  now part of the builtin Cretli MCP catalog, so Codex, Claude, Qwen, OpenCode,
  DeepSeek, CodeBuddy and OpenRouter chats preview a page in the Browser panel
  instead of launching their own Chromium. A call acts for the login session
  attached to the chat (a delegated child inherits it from its parent) and fails
  closed without one; plan, ask and review runs stay read-only. `browser_open`
  adopts the unbound session the user opened in the panel, and
  `browser_screenshot` returns a private temp file path. New `cretli-browser`
  skill and always-apply rule describe the workflow.

- Browser control is easier for agents: `browser_screenshot` captures in CSS
  pixels (`scale: 'css'`), so image pixels match the viewport coordinates
  `browser_input` clicks use instead of being scaled by DPR. A new
  `browser_elements` read lists visible interactive controls — including inside
  Lit/open shadow roots — with role/name/text and a usable selector, and
  `browser_input` gained `click`/`fill` targets by `selector` or
  `role`+`name` / `text` / `label` / `placeholder`. A `browser_input` resize now
  keeps the session's DPR and touch flags (Playwright cannot change them after
  the context is created). Screenshot files are written by one shared helper for
  both SDK and MCP harnesses.

- Settings → Workspace Watcher → Scout: a new `refactor` scan category for
  behavior-preserving code quality (split an oversized file or module, extract a
  duplicated block, simplify deep nesting). The Scout prompt carries dedicated
  heuristics so a proposal is a small, independently reviewable seam rather than
  a rewrite, and the category joins the closed allow-list, the UI checkboxes and
  the `watcher_scout_findings` tool.

- Settings → Workspace Watcher → Scout: daily scan budget (`scoutMaxPerDay`,
  UTC day, `0` disables). The field was policy-only before; the form now reads,
  validates, saves and resets it with the rest of the Scout section.

- Workspace Watcher monitoring dashboard (Settings → Workspace Watcher): a live
  section (mode/pause, each `activeCycles[]` slot with todo/phase/duration/chat
  link, active delegations by harness/status, latest decision), a Gantt-like
  multi-lane timeline (success/failure/blocked tones, 1h/24h/7d filters,
  click-to-detail, live bars for running cycles), throughput/reliability
  statistics (success rate, avg cycle time, daily/weekly throughput, common stop
  reasons, top harnesses by delegation count and verified pass rate), a
  filter-by-kind decision log, and an alerts block (active `stopReason` + clear,
  `backoffUntil` countdown, quiet-hours end). Backed by the new
  `GET /api/workspace-watcher/stats`; `cycleChats` entries now carry `startedAt`
  (mirrored by `buildWorkspaceWatcherCycleClosePatch`, still capped at 20) so the
  timeline shows real durations. Live updates reuse the existing chat-list
  WebSocket (`chatsChanged` reason `workspace-watcher`); EN/PL labels added.

- Workspace Watcher: one deterministic guard per workspace (server-side, no
  LLM) that snapshots ready todos, live chats and delegations, and can drive an
  autopilot. Modes `off` / `observe` / `autopilot` (default off, `maxParallel`
  1). Autopilot spawns one short-lived orchestrator chat per cycle which plans
  or delegates `implement`/`review` via the multi-harness flow and never
  commits, pushes or auto-approves a plan. Durable singleton lease + CAS todo
  claim, restart reconcile, per-UTC-day cycle budget, cooldown, exponential
  backoff, quiet hours, same-findings stop, allowed-harness filter with real
  usage-limit awareness, plan gate (plan-only then wait for a human), push
  dedupe. Exposed through `GET/PATCH/DELETE /api/workspace-watcher`,
  `GET /api/workspace-watcher/decisions`,
  `POST /api/workspace-watcher/{pause,resume,clear-stop,tick,run-cycle,claim-next,reset-plan-requests,findings}`,
  the `workspace_watcher_show` / `workspace_watcher_update` MCP tools and a new
  Settings → Workspace Watcher panel. The Todo tab gets a watcher top bar (mode,
  live status, pause, orchestrator chat link) with a "Why?" decision log, todo
  rows show claimed/queued badges, and the sidebar shows a per-workspace
  autopilot badge. Live updates reuse the existing chat-list WebSocket
  (`chatsChanged` reason `workspace-watcher` plus the `agentPresence` watcher
  summary) instead of a new socket. See `docs/ARCHITECTURE.md`.

- Workspace Watcher: pinned workspace chat. Each workspace gets one durable chat
  (`pinnedChatId`, materialized by idempotent `ensurePinnedChat` when autopilot
  is enabled or on demand, and recreated if deleted) that outlives individual
  cycles. The watcher appends deterministic notices (cycle start/stop, todo
  done, blocked/alert, decision) to it through the new persist API
  `appendChatNotice` — a persisted `meta`/`variant: 'watcher'` record, not a
  per-notification agent run. The sidebar renders a dedicated "Workspace"
  section with a robot icon per workspace (fed live by the existing
  `agentPresence` watcher summary); opening it shows a special notice style
  (timestamp + action icon + description). User commands map onto the existing
  watcher/todo REST APIs (option A: `/pause`, `/resume`, `/stop`, `/clear-stop`,
  `/tick`, `/cycle`, `/skip`, `/status`, `/help`) via
  `GET/POST /api/workspace-watcher/pinned-chat`. Design trade-offs:
  `docs/workspace-watcher-pinned-chat.md`.

- Workspace Watcher docs and acceptance coverage: `docs/workspace-watcher.md`
  documents the architecture, the `off`/`observe`/`autopilot` modes, the lease,
  CAS claim, plan gate and no-commit/push guarantees, and how to debug through
  the `decisionLog`. `tests/workspace-watcher-e2e.test.js` drives the real
  autopilot runtime against the mock chat-run adapter: three ready todos run
  sequentially, a failed cycle blocks only its todo while fresh work continues,
  a restart mid-cycle reconciles once without a duplicate cycle or claim, two
  processes are serialized by the singleton lease, and `off`/`observe` start no
  agent. The `cretli-multi-harness` skill and `CLAUDE.md` now spell out the
  watcher ↔ cycle-parent relationship (`watcher_report` at the end, no parent
  commit/push, children never start further delegations).

- Workspace Memory: a durable per-workspace fact store
  (`data/workspace-memory/<workspaceKey>.json`, keyed by the same
  `workspaceKeyFromCwd` hash todos use) for `decision`, `pattern`, `finding`,
  `blocker` and `context` entries with optional `ttl_ms` expiry. Expired facts
  are hidden lazily on read, writes are CAS-guarded under the shared
  cross-process file lock so parallel cycles lose nothing, and the store is
  bounded. The watcher cycle prompt now carries a capped (3000-token)
  `WORKSPACE MEMORY` section and instructs the orchestrator to record decisions
  before reporting. Exposed through the `workspace_memory_add` /
  `workspace_memory_list` / `workspace_memory_delete` MCP tools, so a Scout scan
  can read what earlier cycles already explored. Review-verify catalog id:
  `workspace-memory`.

- Workspace Scout: a separate periodic read-only LLM scan that proposes work
  instead of executing it. Scout is **not** a watcher cycle: it has its own
  `lastScoutAt` + `scoutScans` schedule/budget (`scoutIntervalHours`,
  `scoutMaxPerDay`, `scoutMaxPerScan`), never touches `activeCycles` or
  `maxCyclesPerDay`, and runs only while the watcher is `observe`/`autopilot`
  and not in quiet hours. It gathers read-only signals (`git diff main`,
  `git log --oneline -20`, changed-file TODO/FIXME/HACK markers, optional test
  results and error logs, existing todos, prior review findings and Workspace
  Memory), starts one `plan`-mode chat, and records findings
  (`{id,title,category,rationale,files[],status}`) in five categories
  (bug/improvement/security/opportunity/documentation). Proposals are deduped
  against existing todos, resolved findings and "already explored" memory.
  Scout never creates a todo; an explicit accept does, and only when
  `scoutAutoCreate` is true (as an `idea` todo with an unapproved plan draft).
  Policy fields
  `scoutEnabled`/`scoutIntervalHours`/`scoutAutoCreate`/`scoutCategories`/
  `scoutMaxPerDay`/`scoutMaxPerScan`; capabilities in
  `lib/workspace-watcher-scout.js` (`buildScoutPrompt`, `parseScoutFindings`);
  MCP tool `watcher_scout_findings` (list/accept/reject/submit, with `list` and
  `submit` allowed in Plan mode for the read-only scan) and
  `GET/POST /api/workspace-watcher/scout`. Fresh proposals also land in the
  pinned workspace chat. See `docs/workspace-watcher.md`.

- Configurable Workspace Scout profiles (MVP — `docs/configurable-scouts.md`
  steps 1–5). A workspace now stores a versioned `scoutProfiles` collection; the
  watcher store schema is raised from v1 to `WORKSPACE_WATCHERS_SCHEMA_VERSION = 2`
  and a v1 row is normalized in place on first read (single writer; see the
  rollout/backup/restore procedure in `docs/workspace-watcher.md`). The legacy
  single Scout migrates to exactly one general profile preserving the prompt,
  categories, sources, schedule, limits and harnesses plus the active-scan token,
  spent budget and proposals; re-reading is idempotent and never duplicates the
  profile or its scans, and an empty workspace reads a virtual, disabled general
  profile without writing. A new profile defaults to `schedule=manual` and
  `enabled=false`, so an upgrade starts no new profile and no TODO on its own.
  Per-profile state (`scoutSchedules` UTC-day counters and `lastRunAt`/`nextRunAt`,
  `activeScoutScans` with at most one unsettled scan per profile, and a bounded
  `scoutScanHistory` of the last 100 per profile / up to 1000 per workspace that
  never trims active or `uncertain` records) lives on the shared row; the workspace
  `scoutScans` budget and `pendingScoutFindings` are unchanged. The heartbeat
  selects due enabled profiles in oldest-`lastRunAt` order so a frequent profile
  cannot starve others, the profile and workspace limits both apply, the reservation
  and both counters are bumped atomically under the store lock, and a failed start
  releases only its own slot (a normal `started=false` keeps the day counter so the
  heartbeat cannot retry-loop a missing model). Adds a versioned template catalog
  (general / bug / security / refactor / documentation / performance) with
  restore-diff / restore, area and Git scope with source toggles, and an executor
  precedence where an explicit profile harness/model overrides the inherited
  orchestrator but is still gated by the allow-list, readiness and favorites (an
  empty intersection blocks the start with a reason). The read-only contract is
  enforced by the host tool policy regardless of the `agent` transport mode.
  Findings dedupe across profiles into one proposal carrying multiple `sources[]`
  with server-owned attribution; a foreign chat/token submit is rejected and the
  201st unique finding is rejected with `capacity_exceeded` without dropping the
  oldest pending. New REST surface under
  `/api/workspace-watcher/scout/{profiles,templates,history}` (profile CRUD,
  `duplicate`/`archive`/`preview`/`run`/`restore-diff`/`restore`,
  `from-template`/`preview-draft`) and the MCP `scout_profiles` tool, while the
  legacy `GET/POST /api/workspace-watcher/scout`, the `activeScoutScan` mirror view
  and the remote `workspaceWatcherScout` client stay backward compatible. Settings
  → Workspace Watcher → Scout gains the profile list and actions, the editor with
  templates and an effective-config/file preview, per-profile scan history and a
  shared proposals inbox (PL/EN). Acceptance map:
  `docs/configurable-scouts-acceptance.md`.

- Builtin MCP `delegation_ack` and `POST /api/chats/:id/delegation-ack` let the
  parent mark a finished report as read and clear the terminal `unverified` flag
  (`acknowledgedAt` / `acknowledgedReason`; `reason` `reviewed` or `accepted`).

- Per-leaf multi-harness loop read-model (`lib/delegation-loop-report.js`) is
  exposed on `GET /api/delegations/stats` as `loop.leaves`, on MCP
  `workflow_show` as `loop`, and as a "loop per leaf" table in Settings → Usage
  (delegation stats).

- The built-in Browser can sign itself in to Cretli's own origin without a
  password. A loopback request to `POST /api/login` with `{ "local": true }` is
  accepted only when it presents the in-memory `x-cretli-local-login` token
  (48 hex characters generated per process, never written to disk or returned by
  the API); `GET /api/auth-status` reports it as `localLogin` and the login page
  completes the sign-in on its own. The token is attached per request and only
  toward Cretli's own origins — never to an allowlisted third-party site or a
  foreign redirect hop — and it is redacted in Browser network output.

### Changed

- Workspace Watcher now accepts up to **10** parallel cycles per workspace
  (previously 5): both the `policy.maxParallel` / `scoutMaxParallel` ceiling and
  the store's `activeCycles` cap are raised to 10. The default stays 1, so
  nothing changes until a workspace opts in.

- Delegation rating calibration: tag `caught_bug`, contradictory tag/score pairs
  are rejected (`contradictory_rating`), and parent ratings no longer raise
  observed model quality in `model_pick` — ranking uses only user ratings
  (`rating_avg_scored` / `rating_n_scored`).

- Nine built-in MCP tools now carry short names so their bridge-encoded form
  fits the 64-character harness function-name cap: `workflow_update`,
  `workflow_show`, `watcher_update`, `watcher_show`, `wmem_add`, `wmem_list`,
  `wmem_delete`, `scout_findings`, `scout_profiles`. The former long names
  (`delegation_workflow_update`, `delegation_workflow_show`,
  `workspace_watcher_update`, `workspace_watcher_show`, `workspace_memory_add`,
  `workspace_memory_list`, `workspace_memory_delete`, `watcher_scout_findings`,
  `watcher_scout_profiles`) still reach the same handler and are classified
  exactly like the new name by every host gate (Plan, review, Scout), but they
  are no longer advertised in `tools/list`. Each renamed tool opens its
  description with the canonical name and the alias it replaced. Alias
  resolution inside those gates is limited to chains the built-in catalog owns,
  so an external server that reuses a built-in basename (`mcp__github__todo_list`,
  `mcp.acme.todo_list`) is no longer mistaken for a Cretli read tool; harnesses
  that rewrite the middle of a long name still resolve.

- Host-owned review verify is now enforced for reviewers that cannot run tests:
  a review child started on a harness whose effective `review_can_run_tests` is
  false (static prior or observed from real reports) is persisted with
  `verifyRequired`, `model_pick` surfaces `review_requires_verify`, and a PASS
  review without a passed `delegation_verify` no longer closes the cycle. The
  persisted `verifyResult` now carries the review `verdict` and `exitCode`, and
  `delegation_show` prints them.

- The review-verify catalog is generated from audited directories at call time
  instead of a frozen constant. A `tests/<id>.test.js` added during a flow is a
  valid id without a server restart; the curated catalog still wins id
  collisions, and the generated manifest is written under the OS temp dir, never
  the project `data/` tree.

- Accepting a Scout finding with `scoutAutoCreate` creates an `idea` todo whose
  plan draft is the finding rationale. `approvedAt` stays empty until a human
  approves it in the UI. A retried create does not overwrite that draft.

- TODO claims serialize across processes with other todo writes, reject
  non-ready or blocked work, expose lease expiry through API/MCP, and clear
  their metadata on completion. Selection respects assignments and sibling
  order; failure-ceiling blockers remain visible until a manual retry.

- Workspace Watcher snapshots include doing/blocked todos, waiting chats and
  recent delegation errors. Event nudges cover observe and autopilot, exclude
  the cycle's delegated chats from occupancy, and stop cleanly on shutdown.

- Workspace Watcher runs up to `policy.maxParallel` cycles per workspace (hard
  cap 5) instead of one `activeCycle`: live cycles live in `activeCycles[]`
  (slot 0 mirrored to `activeCycle` for v1 readers), a start is refused only at
  `activeCycles.length >= maxParallel`, each slot is authorized by its own
  `chatId` (`orchestratorChatId` only covers an idle row), closing a slot keeps
  the shared lease while a sibling is live, and reconcile drops only the dead
  slot. The sidebar autopilot badge and the Todo watcher bar show the live cycle
  count/list instead of only slot 0.

- TODO trees run sequentially by default. Parent status follows its subtasks
  at every depth: completion requires all descendants, and reopening a child
  reopens its ancestors. API and manual agent starts enforce sibling order;
  parallel execution remains an explicit choice.

- Harness statistics use compact mobile lockout alerts, grouped metric cards,
  readable window/status labels, durations in seconds/minutes and wrapped
  error details. Technical lockout codes are collapsed behind a details row.

- Harness overview shows active model lockouts with their reset time even when
  collapsed. The expandable health card now has a visible Statistics button;
  its lockout notice disappears when the reset time arrives or after unlock.

- Optional `@openai/codex-sdk` (and the bundled Codex CLI) bumped to **0.160.0**.
  GPT-6.1 Sol (`gpt-6.1-sol`) is in the API-key fallback catalog. ChatGPT plan
  chats still use the live account list from `models_cache.json`, which this
  CLI can refresh.

- The per-user Browser session cap `MAX_SESSIONS_PER_OWNER` is raised from 1 to
  **3** concurrent sessions. The `session-limit` error hint already names the
  per-user cap and points the caller at `browser_close`.

- Browser diagnostic redaction now also covers the `x-cretli-local-login`
  header, so the passwordless token cannot leak through Console or Network
  output, WebSocket frames or agent exports.

### Fixed

- A Cursor registry rejection that surfaces during a run (`agent.send()` or a
  streamed `status=ERROR`) now quarantines the rejected favorite and falls back
  to Auto, exactly like a rejection during agent create/resume. Before this, only
  the create/resume path handled `Invalid parameters for registry model`, so an
  advertised-but-invalid variant (for example a `grok-4.7` 500K context preset)
  stayed in Settings and failed every later turn. A strict `fast=true` request
  still refuses the silent switch, but the favorite is removed and the chat moves
  to Auto so the next turn is safe. The `context=` variant parameter is also read
  as the context window (`context=500k` → 500000 tokens) instead of falling back
  to the model-prefix default. Covered by
  `tests/sdk-registry-model-recovery.test.js`.

- An OpenCode run that Cretli or the user stops now ends as `cancelled`
  instead of `error`, so it no longer shows a red error or an error
  notification. A delegation child stopped after its `final_report` was
  accepted is not re-finished, and one stopped without a final report finishes
  `cancelled`, not `failed`. A plan-guard stop of an OpenCode run ends as
  `plan_guard_cancelled`.
- CodeBuddy chats now get the Cretli MCP tools. The CLI rejected the bridge
  entry because it had no explicit `type: "stdio"` and started with no MCP
  servers, so no CodeBuddy chat could call `delegation_start`, `todo_show` or
  `watcher_update`. The first prompt is also held (at most 5 seconds) until
  the bridge is connected, because the CLI builds the first model request
  without waiting for MCP servers.
- A model id the provider no longer serves (CodeBuddy `400 model [x] service
  info not found`) now locks that one model out of automatic picks for 24 hours,
  so the Workspace Watcher stops starting orchestrator cycles on it. The chat
  shows what happened and where to change the model instead of the raw 400.
- External stdio MCP servers are now closed when their chat room shuts down.
  Room teardown looked the connection up by an isolation key that omitted the
  workspace file, so one server process per chat session stayed alive until the
  Cretli server restarted.

- Archived chats are read-only: the composer keeps its draft and disables
  sending until the chat is restored. Server-side prompt starts, WebSocket sends
  and forced queue sends reject archived chats with `chat_archived`.

- Archived chats cannot create new child chats or start/retry delegations.
  Delegation starts return `parent_archived` until the parent is restored, and
  the chat store rejects late child creation and nesting under archived parents.

- Automatic watcher and Scout archiving revisits archived parents with children
  created later, including descendants under archived forks. Once the whole
  family is idle and eligible, its remaining chats move into the archive without
  rewriting existing archive timestamps.

- Scout and review chats that store only a workspace folder now appear in the
  matching sidebar clone, including its archive, instead of disappearing from
  both the parent and clone workspace lists.

- Opening an older chat saved in the shared `.code-workspace` directory now
  selects the workspace's configured project folder for watcher and Scout
  controls, preventing an `acme` chat from enabling a `projects` scout.
  Direct chat selection and the sidebar use the same folder lookup.

- A watcher for a shared `.code-workspace` parent directory no longer inherits
  the name of a project configured to use a different folder in the sidebar.

- Opening a workspace watcher now selects its exact folder before Todo loads.
  Rapid switches and late settings responses cannot restore a previous
  workspace; folder-only watcher chats prefer the workspace configured for
  that folder over another workspace that merely includes it. An open Todo
  panel reloads automatically when the workspace changes.

- The Todo watcher bar clears the previous workspace's controls on a switch
  and ignores delayed responses and failures from that workspace, preventing
  another project's active task from appearing under the current chat.

- Todo requests now carry the client workspace for reads, edits, deletes and
  agent starts. Switching workspaces clears the previous list and editor;
  delayed responses from another workspace cannot replace the current list.

- Codex review no longer dies when one shell command is denied. `codex exec`
  still cannot reject a single call, so that turn stops, then the same review
  continues from a follow-up prompt (twice at most) instead of closing the
  delegation. The chat no longer shows the generic "run was cancelled" notice
  for that stop. Ask mode still ends the turn.

- Opening a parent chat no longer leaves the previously active subchat
  highlighted in the sidebar. The active-row highlight lives outside the
  structural render signature and is repainted by a transient patch, but that
  patch was unreachable while the chat-list modal was closed and skipped when
  the mobile drawer was hidden — exactly the state a chat tap produces before
  the drawer closes. The status/refresh frame now runs the transient patch
  regardless of the modal, and opening the drawer repaints the active row as
  soon as it becomes visible.

- Finished-subchat groups can be collapsed again. A group was force-expanded
  whenever the active chat was a sibling of its folded children (i.e. shared the
  group's parent), so clicking the chevron flipped the stored flag but the row
  stayed open. The active chat and its ancestors are never folded in the first
  place, so the group now opens only while searching or after an explicit expand.
  The whole group row also toggles on click, so the count/summary columns of the
  wide sidebar layout no longer act as dead zones.

- Returning to a chat no longer dumps every child-chat link at the bottom of
  the stream. The metadata backfill appended each child whose creation record sat
  outside the mounted history window, so after a PWA resume the tail filled with
  "Child chat" rows. A backfilled child link now attaches only next to the
  delegation card that created it and is skipped otherwise; its own history
  record already paints inline when the window reaches it.

- A review Bash denial now says the block is this command only, and that an
  unknown `review-verify` catalog id is rejected. Reviewers were retrying the
  same id and treating the whole shell as dead.

- Live answer Markdown no longer collapses mid-stream: the chat view discarded
  every whitespace-only assistant delta (`!full.trim()`), so the newlines between
  headings, list items and code-fence lines vanished. Lines glued together and an
  unterminated fence swallowed the rest of the answer as raw text until a reload
  re-read the server-persisted (whitespace-preserving) history. Only a truly
  empty Codex lifecycle payload is skipped now, and `appendRunFinished` /
  `onStreamReset` flush a pending Markdown paint so the last delta is never left
  unrendered.

- Archiving a chat in the sidebar now moves the whole fork subtree (the parent and
  every child) into the Archive together, without ever flashing the children as
  top-level chats. Previously `closeChat` removed the parent row locally, so
  `flattenChatsTree` treated the orphaned children as new roots — they popped to
  level 0 in the live list and again in an open Archive section until a later
  server reload folded them back. `requestArchiveChat` and
  `requestArchiveSettledChats` now stamp `archivedAt` on the whole subtree in place
  (new pure helper `markForkSubtreeArchived` in `lib/chat-tree.js`) and keep every row
  so `partitionChatsByArchive` moves parent and children together, while `closeChat`
  runs as a runtime teardown (`keepRow`) rather than the branch-moving mechanism.
  `requestRestoreChat` uses the server's matching restore cascade and then one forced
  authoritative list reload, so it never splices the parent row out either.
  The archive button's busy state is computed once per render pass
  (`buildForkArchiveBlockedIds`, an O(chats) walk) instead of `isForkSubtreeBusy`
  per visible row, removing the sidebar and chat-modal stutter on large lists. A
  single "archive"/"restore" click issues at most one full `GET /api/chats`: the
  explicit-reload guard (`app_front/features/chat/chatListExplicitReload.js`, wired
  through `shouldSuppressChatsChanged`) suppresses the `archive`/`restore` live-sync
  frame this client caused itself without dropping independent changes.

- Settings → Harness → Cursor SDK → Models no longer hides the `grok-4.7`
  500K context variants. Cretli now mirrors every row from Cursor
  `models.list` instead of dropping a hardcoded model/variant pair, so the
  chat model list matches the API. If Cursor's registry still rejects a
  variant at run time, the SDK room's existing fallback to Auto and favorite
  quarantine handle it.

- Qwen tool tiles no longer turn red for successful calls that merely mention
  "missing": the `tool_search` miss heuristic now runs only for `tool_search`
  results, so `todo_show`, `run_shell_command`, `read_file` and other successful
  MCP/CLI calls report `completed`.

- `todo_show` now prints `truncated=true next_cursor=…` in the body/plan text and
  documents the cursor format, so harnesses that read only MCP `content` (e.g.
  Qwen) can page a long plan instead of guessing the opaque cursor and hitting
  `VALIDATION_ERROR: Invalid detail cursor`.

- CodeBuddy token telemetry reads assistant and streaming usage, deduplicates
  partial/full message snapshots, and uses result totals only as a fallback.

- Sidebar chat statuses update live again without rebuilding the list. Starting
  or finishing work now repaints only the affected row (the row keeps its DOM
  node and the spinning cog no longer restarts), and the working status is still
  there after a reload because the last presence snapshot is remembered per chat
  instead of being dropped while the list is loading. Duplicate presence frames
  from multiple open chats are dropped, a missed frame is repaired from a fresh
  snapshot, and the 15 s agent-states request stays only as a fallback. A burst of
  tools no longer makes the activity label flicker, a WebSocket reconnect no
  longer hides an agent that is still running, and a watcher-only update no longer
  reloads the whole chat list.

- Sidebar on mobile: the first tap after a swipe now always works. The synthetic
  click that belongs to a gesture is swallowed only for 350 ms, and a real
  `pointerdown` clears it, so a swipe that snaps back no longer makes the next tap
  (close button or backdrop) do nothing.

- Sidebar workspace header: a clone group (`cretli • Cretli - landing page`) no
  longer inherits the autopilot badge from a sibling folder of its source
  `.code-workspace`. `resolveWorkspaceWatcherBadge` now checks only a clone's own
  folder, so the badge matches the watcher the group actually belongs to.

- Sidebar chat rows: every status glyph (cog, check, alert, …) now occupies the
  same fixed-width, centred box as the archive/star action buttons. Previously
  the cog's natural glyph width made the cog → archive gap narrower than the
  archive → star gap; equal boxes plus the shared column gap make all three
  gaps identical while keeping the cog in the status icon column.

- Sidebar archive header: the archived-chat count (`908`) rendered at the row
  font size because `.sidebar-workspace-count` was nested under
  `.sidebar-workspace-header`, which the archive header is not. The rule moved to
  the top level, so the archive count now uses the same small count pill as the
  workspace header.

- Sidebar chat rows: the working-state cog now stays in the status icon column,
  aligned with the settled check/alert icons, and the activity label sits to its
  left. A running row reads `label ⚙ archive star` instead of the cog floating
  left of the text and breaking the right-hand icon column.

- Settings → Usage now counts DeepSeek Harness tokens. DSH reports token
  accounting only on the assembled `assistant/message` session event, which the
  event normalizer dropped (it exists to host usage after the streamed text);
  the normalizer now forwards that usage as a synthetic `usage` event, and
  `fromDeepSeekUsage` maps DSH's disjoint `TokenUsage` (`inputTokens` already
  excludes `cacheReadTokens`) onto the canonical bag. In-process DeepSeek
  subagent usage is attributed to the parent room too. Previously the DeepSeek
  column and its chart slice stayed at zero even though `run` events were
  recorded.

- Review no longer denies plain project tests (`node --test tests/<file>.test.js`
  or `node tests/<file>.test.js`, optional pipe to `head`/`tail`). The catalog
  runner stays the audited path. Other node flags, npm, and writes stay denied.
  A CodeBuddy review denial no longer drops the rest of that stream message.

- Archiving a chat is refused while that chat or any nested child still has a
  live run (`CHAT_ARCHIVE_BUSY`). The sidebar archive list keeps the same
  parent/child tree as the live list instead of a flat row of archived chats.

- Workspace Watcher no longer stays on `wait_active` / `max_parallel` after a
  cycle report just because the archived orchestrator is still busy. Late
  mailbox replies to a closed-cycle orchestrator are marked delivered
  (`skipped_cycle_closed`) and do not start another run. That chat's leftover
  occupancy does not count toward `maxParallel` unless it still holds a todo
  claim or an active delegation. A `max_parallel` decision now stores
  `slotHolders` (chat ids and `delegation:<id>` tokens) so Todo **Why?**, the
  decisions API and the pinned-chat line name who holds the slot.

- A parent is no longer woken twice for one child report. When the parent reads
  a terminal report with `delegation_show` (or pages a `final_report` body with
  `delegation_inbox`), that read now counts as delivery (`reportDeliveredAt` /
  `reportDeliveryId: read:…`). A queued mailbox `final_report` for the same
  delegation is finished as `delivered` (`skipped_already_delivered`) instead of
  starting a redundant parent run and replaying the same report ("ponowna
  dostawa"). A report the collector already placed in a parent prompt is skipped
  the same way.

- Builtin MCP tools load in any import order. The read-only guard messages moved
  to `lib/sdk/sdk-guard-messages.ts`, so `delegation-service.js` no longer pulls
  `sdk-plan-guard.ts` (MCP policy → tool catalog → delegation tools) back into
  itself; loading the delegation tools first used to throw
  `Cannot access 'DELEGATION_MCP_TOOLS' before initialization`.

- Continuing a parent TODO now instructs the chat to orchestrate every unfinished
  descendant, with implementation and independent verification subchats before
  moving to the next task. New parent chats start in Agent mode; `todo_show`
  exposes ordered, paginated children and plan approval state.

- OpenCode approval advisor: a filename such as `chat-title-service.js` is no
  longer classified as a privilege command, so a safe read can reach Jev. When
  Jev allows, Once is highlighted for the advisor timeout (default 5s) and the
  reply is sent only if the card is still pending.
- OpenCode approval advisor eligibility: the mutation-only `medium` class is no
  longer blanket-eligible. Only the host-owned `node scripts/review-verify.js`
  runner may be widened; every other mutation (`node`/`python` scripts, `mv`,
  `sed -i`, `git commit`, redirections, …) and any `low` tuple carrying
  `mutation` fails closed. The advisor prompts now describe this two-class
  allowlist, the policy version is `advisor-external-3`, and the reviewer/contract
  comments and Phase 2 doc match the code.
- Claude `AskUserQuestion`: configurable wait (`CRETLI_CLAUDE_QUESTION_TIMEOUT_MS`,
  default 30 min), session idle timer paused while a question is pending, pending
  questions replayed on WebSocket reconnect, and `questionResolved` / UI feedback
  when a reply arrives too late.

### Added

- Each harness now has a dedicated Statistics tab beside Keys and Models,
  showing its last 7 days of runs, errors, latency, plan limits and lockouts.
  Direct links to `/settings/harness-{id}-stats` open the matching panel.

- Settings → Usage now shows per-harness plan windows, measured remaining
  percentage, reset countdown, active model lockouts and a linear exhaustion
  forecast from successive readings of the same window. Missing, stale and
  reset readings never produce a forecast. Claude SDK fractions are normalized
  to percentages; model picking applies the plan penalty at 90% and keeps
  active lockouts excluded.

- Settings → Chat and agents → "Automatic chat titles": choose mode, provider and
  model of the server-side title generator. Providers with a one-shot HTTP
  chat-completion API are offered (OpenRouter, DeepSeek, Qwen, Codex, Claude),
  and Codex (ChatGPT plan) / Claude (subscription) also work without an API key via
  a one-shot local `codex exec --ephemeral` / Agent SDK call with tools denied (uses
  plan quota, writes no chat); `auto` picks the first available. CLI/SDK
  harnesses (Cursor SDK, OpenCode, CodeBuddy) are listed as unavailable with the
  reason. New `GET /api/settings/auto-title/providers` and
  `POST /api/settings/auto-title/test` (writes nothing, never returns a key);
  `PATCH /api/settings` rejects an unknown `autoTitle.provider` with 400. The
  server log now says why no generator ran (no key / wrong OpenRouter key format
  / harness disabled) instead of a generic "no API key".
- Agent-set chat titles: new MCP tool `chat_set_title` (calling chat only, backed by
  `POST /api/chats/:id/agent-title`) and Settings → Chat and agents → Titles →
  "Who sets the title" (server / agent / agent with server fallback). In agent
  modes every harness prompt carries a short instruction to name the chat after the
  first reply and again after a substantial change (Agent mode only, never for
  manual/locked or temporary chats, nor for a delegation chat until its delegation has
  finished); renames go through the same
  sanitizer, CAS and history as server titles, limited to one per 10 minutes and 12
  per day. `PATCH /api/settings` rejects an unknown `autoTitle.source` with 400.
- Chat title history and controls: `POST /api/chats/:id/regenerate-title` (explicit
  regenerate, overrides a manual title), `GET /api/chats/:id/title-history` and
  `POST /api/chats/:id/title-lock`. MCP `chat_show` returns `titleHistory`. Chat
  settings gain a "Title history" timeline (restore an old title, "lock title"
  switch), "Update chat name" now calls the server instead of prompting the agent in
  the conversation, and the chat list marks auto/manual titles. `chatsChanged`
  `reason: 'title'` refreshes an open settings modal without overwriting text being
  typed. Local harness plugins now get the first-turn auto title too.
- Todo panel: multi-select status filter on root tasks (idea / ready / doing /
  done), with subtree preserved and filter choice stored per workspace folder.
- Added the `cretli-release` release-review skill for Cretli chats and a
  project Cursor subagent with the same read-only workflow.
- Claude Code harness on the Claude Agent SDK (isolated optional install).
  It supports Anthropic API keys, the Claude Code plan login, and
  `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, and detects the macOS
  Keychain login. Plan, Ask, and review block edits with a `PreToolUse` hook
  and `disallowedTools`, and load only project settings, so `permissions.allow`
  rules cannot bypass them. Subagent text stays out of the main reply. A stale
  resume session is cleared and the prompt retried once. Cancel interrupts
  before it aborts. Permission denials and API retries no longer fail the run,
  and SDK error codes map to readable messages. Cretli no longer refreshes plan
  tokens itself; Claude Code does.
- OpenCode can use Xiaomi MiMo V2.6 Pro and Flash through a configurable MiMo
  API key and regional Base URL.
- Model catalog favorites can be managed per harness in Settings, including
  model labels that distinguish otherwise identical display names. Added
  harness icon assets and shared skill discovery across `.agents/skills` and
  the existing Cursor skill directories.
- Delegation MCP results now surface `interrupt_code` in
  `delegation_show`/`delegation_wait`/`delegation_start`. A review that only
  starts through `CRETLI_DELEGATION_REVIEW_ALLOW_UNCERTIFIED=1` returns
  `review_uncertified=true` with a visible warning instead of silently looking
  certified.
- The OpenCode approval broker advisor can speak the System One protocol
  (Jev/Laya) as well as the existing OpenAI-compatible chat protocol. Settings
  gain `approvalBroker.advisor.protocol` and `minProbability` (the `noul`
  threshold, clamped to 0.5–0.99), and the advisor audit records the protocol.
- Delegation ratings: the parent rates a finished job with MCP
  `delegation_rate` (stars 1–5, allow-listed telemetry tags, optional note) and
  the user from the delegation card over `POST /api/delegations/:id/rate`
  (weight 2× in the mean). Ratings are immutable per (job, rater) — an
  identical replay succeeds, a changed payload conflicts — stored as metadata
  in the rotating `data/delegation-ratings.jsonl` (no report text), and blend
  into `model_pick` quality for every role including review (max 25% share, an
  exact no-op without ratings). Settings → Usage shows the star average and
  count per harness/model/role. The multi-harness skill requires a parent
  rating after FAIL → fix → PASS and when a report is rejected.
- Delegacje zbierają teraz metryki efektywności per run w polu `metrics` rekordu
  (wszystkie pola nullable — brak danych to nie błąd): tokeny `tokens_in` /
  `tokens_out` oraz `tokens_out_per_sec` (harness Cursor SDK, z `lastUsagePayload`),
  `tool_calls_n` (licznik zamkniętych tool calls w SDK) oraz `files_changed` /
  `lines_added` / `lines_removed` z snapshotu `git diff HEAD` przed startem i po
  zakończeniu (tylko implement/fix; git działa dla każdego harnessa). `model-pick-history`
  agreguje z tego `median_tokens_per_sec` (każda rola) oraz `median_tool_calls` /
  `median_files_changed` (implement) w bloku `observed`. `model_pick` wystawia te
  pola na `candidates[].observed` (tylko odczyt; ranking nadal blenduje `pass_rate`
  przez observed quality, nie mediany wydajności).

### Changed

- Claude chats keep one streaming Claude Agent SDK session per chat instead
  of starting a Claude Code process for every prompt. Model, permission mode,
  and MCP changes apply to the live session through the SDK control calls.
  The session restarts with resume only when the mode class, workspace, or
  auth changes. Cancel interrupts only the current turn. Idle sessions close
  after `CRETLI_CLAUDE_SESSION_IDLE_MS` (default 10 minutes), and
  `CRETLI_CLAUDE_STREAMING_SESSION=0` restores one process per prompt. Claude
  chats now set the `claude_code` system prompt preset. Before this change the
  SDK sent an empty system prompt.
- Claude chats receive the Cretli MCP bridge. Builtin tools, including
  `delegation_reply`, are loaded in the prompt instead of deferred tool search.
- Delegation runtime skips empty outbox flushes and drains mailboxes only for
  known chats with queued messages.
- Updated the Cursor and Codex SDK optional dependencies. SDK model registry
  rejections now remove the rejected model from favorites and reset the chat
  selection to Auto. Skill context is included in SDK prompts when a skill is
  selected by the user.
- Delegation boot recovery now shares `probeChatRunLiveness` with the runtime
  worker: unknown adapter state (missing adapter, null state, exception) keeps
  the occupied slot instead of interrupting, confirmed idle
  `running`/`waiting_for_input` gets the same 60s orphan grace as the worker,
  and the starting timeout fires only on confirmed idle. Interrupted jobs carry
  a durable `interruptCode` (`server_restart`, `starting_timeout`,
  `running_orphan`; legacy rows stay empty). Only `server_restart` may be
  continued, and only once per record; other codes and legacy interrupted rows
  are stop-only. The parent skill documents the report-state persistence and the
  narrowed `exclude_harness` rule.

### Fixed

- Delegation run metrics: SDK `tool_calls_n` is recorded only for
  `implement`/`fix` (plan/review stay null); `beginHarnessRun` clears
  `room._lastUsagePayload` so a retry on the same room does not inherit stale
  token totals; git diff metrics count a file when a run reverts pre-existing
  dirty work to HEAD even when line deltas are zero.
- Completed delegations no longer leave a stale `runStoppingAt` marker that
  blocks workspace `implement`/`fix` for other parents after the child run is
  gone (including across server restarts). Terminal rows past the stopping
  stale window release the slot and persist a cleared marker; `workspace_busy`
  responses name the blocker delegation id and parent chat.
- DeepSeek review delegations no longer die within a second with Cordis
  `cannot create effect on inactive context`. The read-only review overlay
  paired `read-only` with approval `never`, which no stock DSH permission
  preset matches, and its `sandbox-policy` override dropped the required
  `workspaceRoot` (loader patches replace the whole `config`). The overlay now
  declares a `cretli-review` preset as the default and restates
  `workspaceRoot`; the test boots the real `dsh` with the overlay instead of
  only matching YAML text.
- OpenCode approval broker: a room recreated without delegation metadata now
  rehydrates its delegation from the saved child chat (active job with a matching
  `childChatId` only) before subscribing to events. `off`-mode delegated reads
  stay inside the assigned workspace, and Cretli `data/` secrets such as
  `data/config.json` are never auto-approved in any mode. Secret detection also
  covers shell separators glued to the path (`data/config.json|head`), globs,
  braces, quotes and alternate spellings (`data/*.json`, `data/./config.json`,
  `'data/'config.json`, `HEAD:data/config.json`), searches that target the
  `data/` directory (`rg foo data/`, `cd data && …`) and environment dumps (`env|head`,
  `printenv`, `export`). Relative `..` tokens (`..`, `../other/x`,
  `lib/../../x`) are resolved against the workspace, and commands with shell
  expansion (`$VAR`, `$(…)`, backticks, `~`) always go to the user; `$` inside
  single quotes is literal and does not count. This is a token heuristic, not a
  shell parser: `cd` state across commands, a bare `data` search target without
  a slash (`grep -r key data`) and recursive searches of the whole workspace are
  not tracked. A permission that
  was already pending before the room was recreated is not replayed by the event
  stream and still needs a manual answer.
- Codex review no longer aborts the delegation on read-only `git remote`
  (`git remote`, `-v` / `--verbose`, `show`, `get-url`). `add`, `remove`,
  `rename`, `set-url`, and `prune` stay denied.
- Browser navigation no longer fails on an empty GET/HEAD body that Chromium
  exposes as JSON `null`. Added explicit workspace debug opt-ins for reaching
  Cretli's own origin and accepting invalid TLS certificates; both remain off
  by default.
- Duplicate SDK catalog labels now expose model IDs and variant parameters so
  distinct models remain identifiable in pickers.
- Replaced a private LAN address in the Browser settings example with a
  generic host name.
- Skills are now loaded into the prompt only when explicitly invoked with
  `@skill-name`, avoiding accidental activation when their names appear in text.
- SDK history replay starts every initial window, fetched page, and prepended
  older page on a user turn. A run keeps its leading Thinking block, so reloading
  or paging an older run rebuilds the same Activity trays as the live stream
  instead of splitting the first tool calls into a standalone tray.

- Added the default-off OpenCode approval advisor Phase 2: a single redacted,
  HTTPS/DNS-pinned OpenAI-compatible request for opt-in low-risk reads, with
  daily quota, fail-closed errors, request-id idempotency, secret-safe audit and
  no automatic write/edit/network approvals.

- Browser hardening: DNS pinning is documented as defense-in-depth rather than an
  IP-level guarantee; every navigation/subresource redirect hop is policy-checked;
  URL userinfo, IPv4-mapped/NAT64/6to4 metadata, and Cretli's own origin
  (including `CRETLI_PUBLIC_ORIGIN` behind a reverse proxy) are rejected; loopback
  (`allowLocalhost`) and RFC1918/ULA (`allowPrivateNetwork`) are separate opt-ins;
  Chromium no longer inherits `CODEX_SESSION_ID`/`CODEX_THREAD_ID`; REST input and
  `force` screenshots share the WS rate caps; the panel paginates with the real
  `nextSince` cursor and reads `canGoBack`/`canGoForward` from CDP history; and
  non-proxied WebRTC UDP is disabled at launch.

- Review fanout no longer marks jobs `failed` / `adapter_incomplete` while the
  child waits for approver input: OpenCode review auto-allows non-mutating
  permissions, implement/fix keep Ask with `waiting_for_input`, and
  `delegation_wait` keeps `slot_occupied` until the job is truly terminal.

- Chat catch-up no longer duplicates the last **Answer** bubble when the live
  card is already on screen and a later usage/run-finished block sits after it.
  The same historySeq / room seq reuses the existing card instead of inserting
  a second copy. Already stacked copies collapse on the next history apply.
  CreatePlan snapshots (`{"plan":""}` then the full Markdown) share one
  Implementation plan card by call id instead of leaving 3–5 running copies.

- Consecutive idle-wait cards stay one series: later ticks reuse the previous
  waiting block instead of stacking a new card after compact status/system
  lines or a dropped live pointer. Already stacked cards collapse into the
  newest one immediately (next tick, history replay, or isolated insert).
  Polish timeout notices with „Próg ostrzegawczy” parse as the same series.
  History stores `progress` on those notices so F5 restores one newest-first
  card. Review-verify catalog ids: `timeout-progress-series`, `notices`.

- Review children no longer die on MCP probes: opaque or mutating MCP is
  denied without aborting the SDK run, and `delegation_reply` stays allowed.
  `model_pick` for plan/review skips uncertified harnesses (Codex) so the
  parent does not get a favorite that `delegation_start` will refuse.

- Parent mailbox analysis cannot impersonate the child: `delegation_reply`
  `chat_id` must be the calling chat, inbound `[CHILD REPLY]` tells the parent
  not to call `delegation_reply`, and a second `final_report` without an
  attempt id is `already_terminal` once any final exists for that job.

- `delegation_reply` run/attempt mismatch (409) now names the executing
  `run_id`/`attempt_id` so children can retry after a stale `delegation_show`.
  MCP bridge `/api/mcp/bridge/call` forwards request abort when the client
  disconnects before the response is sent.

- Compact tool tiles no longer stay on a spinner after the answer finishes:
  start/result events share the same call id (including newline-concatenated
  Cursor ids), and leftover running tiles close when the run is idle even if
  history omitted FINISHED. The agent idle timer no longer treats local
  `_agentState` as live work, so `onHarnessIdle` can clear the tray.

- Review delegations no longer look successful when the child stops on a
  one-liner or compacted thinking dump: that finish is `failed` with
  `adapter_incomplete`. `model_pick` for `review` skips `*flash*` ids.
  OpenCode waits 180s for the first SSE event (still overridable). SDK and
  OpenCode idle watchdogs do not cancel a run while native tools are in
  flight.

- `model_list(..., enabled_only=true)` no longer lists the whole catalog when
  Settings favorites are empty (default deny). Those rows are not
  start-eligible; the empty-favorites `delegation_start` error says so.
  One-shot “named model” delegations skip `model_pick` and workflow in the
  multi-harness skill; `review_uncertified` is not an `implement` bypass.

### Changed

- DeepSeek **review** delegations are certified: DSH starts with a generated
  read-only sandbox patch and headless approval policy; adapter capabilities
  declare `sandboxReadOnly`. Review turns no longer abort the whole job on
  sandbox-denied writes (same as OpenCode/OpenRouter).

- Chat UI stays responsive with large sidebars: background WS sync no longer
  re-renders every disconnected chat, list status updates coalesce on rAF, and
  each workspace shows 40 live chats until you expand. `GET /api/chats` omits
  `summaries` unless `includeSummaries=1`. History-batch posts up to 16 chats
  and backs off empty pulls. Model catalogs and GitHub load after Settings /
  idle. SDK Markdown skips PTY heuristics, forced layout, and `innerText`
  copies; highlight.js is a lazy chunk. Heartbeat is 30s; command poll 15s.

- Chat boot no longer fetches harness model catalogs (CodeBuddy / OpenCode /
  SDK) until Settings → Harness. `GET /api/chats` skips archived rows unless
  the archive section is open. Collapsed workspace groups render the header
  only. markdown-it is a lazy chunk; history replay yields after 20 records.
  The ping loop scans open sockets every 5s. Boot coalesces overlapping
  chat-list GETs (`skipIfInFlight` on panel show). History-batch waits 1.5s
  for the sidebar snapshot, skips idle ids when the visible set is empty,
  and posts at most two batches per poll. Title sync is 120s and skips an
  in-flight list load. Disconnecting a background WS drops it from the ping
  set. markdown-it loads on first render, not on rich-view mount.

- Sidebar agent badges update from coalesced `agentPresence` on existing
  `/ws-agent-sdk` sockets (widget-scoped). HTTP `agent-states` is skipped only
  while that feed is fresh and Redis multi-instance is off. Live tool names
  are allowlisted basenames; Completed/Failed from the server beat a stale
  local “working” state.

- Chat history polls no longer overlap the 15s timer with gap-recheck, and
  `getChatHistory` reuses in-flight GETs. Diagnostic commands have one poll
  (paused while the document is hidden); the 30s heartbeat no longer pulls
  commands. Background HTTP history uses the WS reconnect batch/concurrency
  budget (never 0 on mobile), skips chats already covered by WebSocket unless
  a delegation is pending, and does not clear `_pendingRemoteHistory` while
  the view still lags the server. Multi-chat history pull is
  `POST /api/chats/history-batch` with an explicit id list (empty body is 400,
  widget scoped). `GET /api/chats/:id/history` stays compatible.

- Product decision (2026-09-20): delegations do not get a Dream-RSI layer.
  An `attempt` is a retry of the same job (fencing and idempotency), not a
  search branch with siblings. `VERDICT` is another model's opinion
  (`PASS`/`FAIL`/`BLOCKED`), not a fixed numeric replay evaluator, so
  offline policy dreaming on stored jobs would be guessing. The server
  keeps linear parent-loop state (role, round, stop) and does not
  sequence exploration, worktree implementation fanout, or simulator
  replay. Review fanout stays an optional width cap, not an executor
  pool or decision tree. Isolated worktrees plus a hard test score remain
  a possible later product, not a Dream-RSI plugin on today's store.

### Added

- Builtin MCP `delegation_wait`: bounded long-poll for parent jobs (`timeout_ms`
  default 20s, max 25s, below the 30s bridge HTTP timeout; `until` all|any).
  Returns `done`/`pending` plus per-id slot/outcome/verdict, not the report.
  Chat UI shows “Waiting for N agents” above existing delegation cards.

- Cursor SDK chats automatically receive bundled Cretli skills and agents through
  a skills-only runtime share, without loading the Cretli repository rules.
  The agents panel includes project skills; context queries accept a chat workspace.

- Two concurrent **review** jobs on one parent are the default
  (`CRETLI_DELEGATION_REVIEW_FANOUT`, cap 2). Set `=1` to keep a single
  review slot. Implement/fix stay exclusive. A third review returns
  `review_fanout_full` (MCP CONFLICT). This is not the D10/M12 executor
  pool. The execute-plan command in chat only blocks when a mutating job
  is already active; two review cards and “Waiting for N agents” stay
  visible together. Settings Delegation center keeps Stop per job.

- Builtin MCP `model_pick({ role, exclude_model, exclude_harness })` selects a
  Settings favorite for plan, implement, review, or fix on a harness that is
  enabled, ready, and delegatable. Empty favorites are unset for this pick (not
  the whole catalog). Ranking uses frozen heuristic `cost_tier` /
  `quality_tier` / `speed_tier` (local table + regex, not scraped benchmarks):
  implement prefers cheaper eligible favorites; plan/review prefer quality.
  Matcher lists are eligibility only. After a usage-limit or dead-harness fail,
  pass `exclude_model` / `exclude_harness` and start the next candidate (skill
  cap 3). `model_list` rows include those tiers and profile `roles`. Child
  chats cannot start another `delegation_start`. Skill/agent
  `.cursor/skills/cretli-multi-harness` and `.cursor/agents/cretli-multi-harness.md`
  describe the parent loop (no Cursor `Task`; parent does not commit or push).

- Delegation contract, review guarantees, and parent-loop durability
  ([docs/DELEGATION-AUDIT-2026-09-20.md](docs/DELEGATION-AUDIT-2026-09-20.md)):
  MCP list/show include `task_outcome`, `slot_occupied`, `run_stopping`, and
  parsed `VERDICT`; inbox `id` pages the body. Review capabilities split
  `preExecDeny` / `abortOnMutation` / `sandboxReadOnly` (event abort is not a
  write block). Uncertified review adapters are refused unless
  `CRETLI_DELEGATION_REVIEW_ALLOW_UNCERTIFIED=1`. Health `ok` is readiness
  (stale or hung tick is not ready). Orphaned `running` is interrupted after a
  60s grace when the adapter is confirmed idle. Parent workflow state
  (`delegation_workflow_show` / `update`) stores rounds/findings/deadline
  without a server sequencer. Same-workspace mutating jobs from two parents
  return `workspace_busy`. Opt-in `CRETLI_DELEGATION_GLOBAL_LIMIT` caps occupied
  slots. Empty Settings favorites now deny `delegation_start` by default;
  `CRETLI_DELEGATION_EMPTY_FAVORITES=all` restores the previous start behavior.
  Review-verify catalog includes representative isolated delegation tests.
  Workflow updates store every applied `idempotencyKey`→fingerprint (replay of
  an earlier key is a no-op). `materialRevision` is a code/artifact id; a second
  identical FAIL stops only when findings and material revision are unchanged.
  MCP writes go through the in-process or remote API client (`GET`/`POST`
  `/api/chats/:id/delegation-workflow`); the in-process client also refuses
  child/foreign `chatId`. Adapter `getState` null/unknown no longer counts as
  confirmed idle; orphan grace starts at the first confirmed idle observation.
  Deadline cancel is non-blocking (deduped per delegation/attempt).
  `same_findings` compares a new FAIL with the last FAIL review's material and
  findings snapshot, so a separate material patch no longer deadlocks.
  `delegationService.cancel` fences `attemptId`/`runId` after adapter `await`
  so a stale cancel cannot finish or release a newer attempt.
  Multi-harness skill has `loop` and `fanout-review` modes, infra retry with a
  new idempotency key, and `TASK:` plus parent verification. MCP list/inbox
  text uses full UUIDs and `scope=all`. OpenCode first-event timeout
  sets `adapter_timeout`. `readDelegationMaterialRevision` snapshots git HEAD
  plus dirty status. Workflow stores `lastReviewer` for review rotation.

- Copy-ref on saved user and assistant chat blocks: one clipboard line
  `cretli-ref chat=<full-uuid> seq=<n>`. The receiving agent loads the current
  saved text with builtin MCP `chat_event({ chat, seq, field: "text" })` (page
  with `offset`/`length` until `next_offset` is none). Thinking, tool, queued,
  and in-flight blocks stay hidden. Copy content, Fork, and Pass are unchanged.
  No new HTTP endpoint, composer auto-expand, `content_hash`, or seq ranges.

- Mobile overlay: swipe the chat sidebar left to dismiss it, or swipe in from
  the left screen edge to open it. Desktop, pin, and Safari back-swipe are
  unchanged.
- Delegation Phase IIIb: retry-delivery always requires `mailboxId` (including
  0 or 1 retryable messages), coalesces parallel/replayed delivery and task
  retries, recovers a `final_report` crash after the durable attempt result,
  and adds an isolated HMR=0 Playwright pass of Settings → Delegations.
  Adapter coverage is per real `*-agent-ws` module; live paid models stay
  deferred. See [docs/DELEGATION-MODERNIZATION-PHASE-3B.md](docs/DELEGATION-MODERNIZATION-PHASE-3B.md).
- Delegation Phase III: finishDelegation persists a durable attempt result
  without auto-reviewed, and holds the parent slot until the child run is idle.
  Busy start/retry returns `job_in_progress`, `run_stopping`, `stale_running`,
  or `unknown` with `delegationId`/`attemptId`. MCP maps `still_active` and
  `parent_busy` as CONFLICT. Retry-delivery targets one mailbox message.
  Settings Delegation center confirms mutations, shows API errors, paginates
  past 40 jobs, and documents an HMR=0 webpack `--no-watch` one-shot. See
  [docs/DELEGATION-MODERNIZATION-PHASE-3.md](docs/DELEGATION-MODERNIZATION-PHASE-3.md).

- Delegation runtime health (`GET /api/delegations/runtime`) and a Settings
  Delegation center: worker vs process liveness, delayed ticks, degraded
  recovery, scoped summaries, retry-task vs retry-delivery.
- Single-writer lock for JSON delegation files, schema rejection for newer
  documents, controlled boot/shutdown, and a SQLite backend (`node:sqlite`)
  with backup/migrate/rollback. Default store stays JSON until an operator
  migrates. See [docs/DELEGATION-STORE.md](docs/DELEGATION-STORE.md).
- Isolated server E2E for delegations (separate port and data directory,
  real SIGTERM). Live paid-model adapter certification is not included.
- Delegation Phase IIb isolated E2E: SIGKILL during start/accept, busy-parent
  mailbox, two `waiting_for_input` cycles, run-count after recovery, and a
  Playwright pass against the live Settings Delegation center (filters,
  retry-task vs retry-delivery, keyboard, PL/EN, mobile, workspace scope,
  browser reconnect to that instance's WebSocket).

### Changed

- Sidebar chat rows archive on the archive icon instead of deleting. Archived
  rows restore with the matching icon. Permanent delete stays in the chat
  dropdown and the chat menu.

- Cursor SDK agents treat other harness models as available for a sub-chat
  through `harness_list` / `model_list` / `delegation_start`. Cursor `Task`
  still only lists Cursor-local models; that list is not the Cretli catalog.

### Fixed

- Cursor SDK review no longer aborts when Grok (and similar models) call
  builtin read MCP through the generic `mcp` wrapper. The guard classifies
  the inner `toolName` (`delegation_show`, `chat_history`, …). Opaque or
  mutating MCP still denies and still aborts the SDK review job.

- Chat list presence poll no longer sends every chat UUID in
  `GET /api/chats/agent-states?ids=…`. A long query plus cookies hit Node's
  16 KiB header limit (`431 Request Header Fields Too Large`). The poll omits
  `ids` and the response is a compact map (busy / waiting / attention only;
  missing id = idle). History-revision GETs still send `ids` when short; when
  omitted they return the widget/main allowlist, not the unscoped in-memory
  index.

- After PWA lock/unlock, the SDK mode bar shows “Syncing messages…” /
  “Synchronizacja wiadomości…” while history catch-up sleeps (mobile 2.5s)
  or waits for WS replay, instead of a stale generating/connecting label.
  The label clears when the cycle finishes, after 8s, or if IndexedDB/fetch
  hangs (tracker then allows the next resume). A hidden document after that
  sleep skips HTTP fetch. Composer, draft, scroll, recovery modal, and the
  service worker are unchanged.

- Review verification is a host-owned runner (`node scripts/review-verify.js`)
  with a frozen catalog, isolated data dir, and temp cwd. Cursor SDK review
  offers native `shell` for that runner and read-only explorers; edit/delete
  stay withheld and mutating commands abort the turn (no pre-exec hook).
  Arbitrary `tests/**/*.test.js`, `--test-reporter`, and mutations stay denied.
  Harnesses that can reject before exec do not abort the review job after a deny.
  DeepSeek review no longer dies on DSH `todo_write` (same list as Cursor
  `todo`); file `write`/`edit` still abort that job.

- OpenAI voice Live no longer cuts the assistant off mid-word: `max_output_tokens`
  is 600 (was 220, shared with audio tokens). Session logs record `response.done`
  status when a turn is still incomplete.

- Returning to the PWA no longer leaves an active chat missing replies that
  already exist on the server: HTTP catch-up runs after short background
  intervals, open sockets, and WS replay, store ACK is not treated as proof
  the view is current, and a missed `sdkHistoryChanged` or another client's
  history read no longer disables recovery. A later live mailbox/delegation
  card does not hide an earlier hole, catch-up is chronological, render
  failures do not advance watermarks, and polling does not mark an open
  WebSocket healthy after error or deferred sync. Stale pong detection now
  uses the first unacked ping. Catch-up now keeps a view-instance guard through
  fetch/apply, applies `localUser` prompts from other clients without duplicating
  optimistic echoes, notes historySeq for already-rendered live/replay events
  without jumping past holes, and starts contiguous coverage from the hydrated
  window rather than a lone live card. A failed HTTP catch-up during reconnect
  no longer advances room watermarks for unrendered WS replay, so a later
  retry still shows the missing reply exactly once. A live `applyEvent` throw
  keeps that room seq as a hole: a later seq 102 or `sdkRunFinished` does not
  mark seq 101 covered, and catch-up or WS retry still renders response 101
  exactly once, inserted before the later card (assistant, run-finished, or
  delegation) without a destructive full replay. Room event seq is compared
  only inside a proven `eventStreamId`; a new stream's seq 1 is not placed
  before an older session's seq 102, and a missing stream id does not invent
  a global room order. Isolated Chromium coverage exists for the
  transport→store→DOM path and a production resume path with mocked HTTP plus
  IndexedDB; a real Android/iOS PWA session was not run.

- Child `delegation_reply` with `final_report` no longer awaits cancel of its
  own SDK run. That deadlock left the MCP bridge spinning until the agent was
  cancelled. The report is persisted and returned first; leftover-run stop waits
  a short grace so the MCP tool result can land, skips cancel when the run is
  already idle, and rewrites that leftover `sdkRunFinished` to completed on
  every harness. Only the accepted `finalReportRunId` is rewritten, so a later
  user cancel in the same child stays a real cancel. The frontend also ignores
  `lastErrorCode=delegation_final_report`. Leftover cancel after an accepted
  `final_report` is silenced by the `runId` fence and covered by kernel rewrite
  plus hydrate recovery tests; the child-stop timer stays an ingest window, not
  an SLA. The Activity tray shows **Reported** / **Raport wysłany** (green),
  not CANCELLED: leftover `status` events are rewritten the same way, and a
  later cancel in that run cannot replace a reported/completed tray.

- Swiping the sidebar closed no longer snaps it back open when pointer capture
  is lost as the drawer slides under the finger.
- Starting a sidebar swipe no longer flashes the page under the drawer (CSS
  closed transform `translateX(-100%)` for a frame when transition was cut).
- Mobile overlay keeps the sidebar resize handle; swipe-to-close ignores
  `#sidebar-resizer` instead of disabling pointer events on it.

- MCP/CLI archive, restore, and delete now push `chatsChanged` on agent
  WebSockets so the sidebar reloads without a page refresh. Bulk archives
  coalesce to one `GET /api/chats`.

- SDK `status` FINISHED now stops Thinking spinners and marks every Activity
  tray of that run. The last tray could already show FINISHED while earlier
  trays stayed RUNNING and the Thinking block kept spinning after the chat
  was idle.

- Related-chat cards in a parent stream hid after the child was archived: the
  sidebar dropped them, but history replay still painted “Child chat” rows.

- A finished review child no longer keeps the read-only tool lock on later
  Agent turns in that chat. The host used to treat sticky
  `delegationAssignment=review` as Plan mode (`Plan mode blocked execution`)
  even after the job completed. The review guard now lasts only while the
  job is active, and the deny message names the review assignment.
- Delegations: distinct child replies and per-attempt final reports; retry no
  longer inherits review or suppresses the new report; oversize tasks fail
  before creating a job; start/retry cannot overwrite an early terminal
  status with `running`; cancel during a delayed start stops the late accept;
  outbox delivers an attempt snapshot and marks only that intent after a
  confirmed result; corrupt `delegations.json` is not silently replaced;
  HTTP ack/retry honor the requested workspace; a second `waiting_for_input`
  cycle is recorded.
- Delegation runtime worker catches timer failures (corrupt JSON included)
  without an unhandled rejection or process exit; it reports a degraded
  state, retries with backoff, and does not rewrite the damaged file.
  Outbox delivery patches one intent on the latest record so an append
  during `await` is not dropped; ticks do not overlap, and boot/bridge/runtime
  flush is serialized.
- Delegation store safety: remigrating a switched directory no longer wipes
  SQLite; JSON→SQLite copies resume from a checkpoint and hash full records;
  owner lock does not steal a live writer during the metadata gap; SQLite
  CAS reads, validates, and patches inside one transaction; shutdown honors
  its deadline and keeps the lock while a late store callback can still
  write; runtime health scopes mailbox counts and stays readable when the
  store is corrupt; a newer SQLite schema is refused before any mutation.

### Changed

- Review assignments apply a read-only tool profile on adapters
  (including DeepSeek) while that job is still active; the child still runs
  as Agent. After the job ends, follow-up turns in the same chat follow SDK
  mode. Dedicated read tools stay available during review; mutating tools
  and shell are denied without a shell command allowlist. Report prompts
  include blockers and artifacts; large reports are truncated in the parent
  context with a pointer to `delegation_show`.
- JSON persist remains the single-process store. A 200-item write/read
  measurement and overlapping same-process writes stay acceptable; two
  processes writing the same file can lose updates (last writer wins). No
  new engine or executor pool in this change.
- A periodic delegation runtime worker flushes the outbox with backoff,
  times out stuck starting/cancelling/dispatching jobs, and drains mailboxes.
  It does not treat a live in-process start as a boot interrupt.
- A delegated child job that ends as completed, failed, or interrupted now
  enqueues one parent mailbox reply (`Child reply`) when the executor did not
  send `delegation_reply`. Cancel and start/retry failures do not ping the
  parent. The report collector skips jobs whose reply is queued or delivered.

### Added
- Isolated Playwright fixture for the real delegation history card
  (`npm run test:e2e:delegation-card`): replay/reconnect, retry, cancel,
  errors, and uncertain delivery, with mock endpoints on a separate port
  and without touching the running app store.
- DeepSeek and Qwen Settings catalogs load live vendor `GET /models` lists when
  an API key is set (15-minute cache, fallback on timeout or error). DeepSeek
  default is `deepseek-flash` (V4.1 Flash); retired Flash ids remap in the
  enabled-model list so the chat picker matches the live catalog. The DSH
  `llm-deepseek` overlay declares image input on Flash so `read_image` works
  (stock DSH treated unlisted ids as text-only).

- Chat history shows a clickable parent/child link when a harness creates a
  child chat, forks a conversation, or nests a chat in the sidebar.
- Chat mode selector is one Plan / Agent / Ask dropdown (same pattern as
  Build plan). Ask is a distinct read-only mode: questions and analysis
  with allowed reads, without file edits, plan persistence, TODO sync, or
  treating “yes” as approval. Mutating tools, MCP writes, and delegation
  start are blocked before execution. Codex Ask also denies mutations;
  Codex Plan stays prompt-only. Cursor SDK still receives only
  `agent` | `plan` natively; Ask maps to agent plus disallowed tools.
- MCP integrations in Settings: stdio and Streamable HTTP servers, workspace and
  harness scope, secrets stored apart from `data/mcp.json`. Agents receive tools
  through a Cretli-managed bridge. Plan blocks writes before the handler runs,
  using the live session mode rather than the client request. Operator setup:
  [docs/mcp/SETUP.md](docs/mcp/SETUP.md).
- Builtin Cretli MCP tools for TODOs, saved chat plans, plan-execution
  delegations, and catalogs of tasks, agents, harnesses, and models. Reads stay
  allowed in Plan; creates/updates and delegation start/cancel/reply need Agent.
  `delegation_start` can target a saved plan or a chat-history message.
  `delegation_reply` and `delegation_inbox` share the same mailbox as the chat
  arrows. The catalog is shared by the in-process server and `npm run mcp`
  (`scripts/cretli-mcp.js`). Standalone stdio requires `CRETLI_MCP_WORKSPACE`
  and `CRETLI_MCP_MODE` (Plan blocks writes without a bridge token). Long
  plan/TODO/delegation details are
  paged with a revision-bound cursor (`todo_show` / `chat_plan_show` use
  `updatedAt` / plan revision; `delegation_show` hashes the field content with
  the delegation id).   `chat_history` pages conversation events by seq (optional
  tool args/results, `fork_parent_chat_id` on `chat_show`). `chat_event` reads a
  UTF-16 slice of one event field. Forward pages send
  `since`+`limit` (not `tail`). Each page has a character budget; paging
  cursors are in the text as well as structured data. Chat list/history
  default to the calling workspace; pass `scope=all` to read another workspace.
  Harness/model catalogs are served from
  `/api/harness-catalog/*` so an external stdio client uses the target instance.
  `model_list` rejects a missing, empty, or unknown harness instead of falling
  back to Cursor SDK.
- Cursor SDK conversation stores: ignore patterns are synced onto every
  attached workspace root **and inside store directories**; the agent is
  reloaded after create/resume so a session started before those files still
  sees them. OpenRouter also denies shell commands that name those paths.
  Live check: `npm run test:live-cursor-sdk` (separate completed Glob/Grep/Read
  attempts and distinct hello-file **contents**; production persist fork of
  Ask vs a newer Delegations transcript; ignore applied after a warmup turn
  then `reload` + resume. `@cursor/sdk` 1.0.30: Glob of a store dir completes
  empty; native Read of ignored jsonl/symlink drops `completed` — not a pass;
  native shell can still cat stores — not claimed as MCP-only).
- Chat message arrows: **Pass to child** opens the harness picker and starts a
  delegation from that history message; **Reply to parent** sends the message
  to the communication parent. Sidebar grouping (`forkParentChatId`) does not
  change the reply target. Busy or waiting recipients queue the mail until the
  current run ends; Plan is not switched to Agent. Finished child work stays
  unverified until **Mark as reviewed**. Message and text delegations report
  only through the mailbox; plan-execution jobs still inject a parent-turn
  report. Duplicate starts with another idempotency key while a job is active
  return `409` instead of replaying the other job.
- PWA push when an agent is waiting: OpenCode permission / question prompts
  and Qwen `ask_user_question` reuse the same VAPID subscriptions as
  agent-finished notifications. The existing Settings toggle covers both.
- `npm run chat` talks to a running server over the HTTP API (list, show,
  archive, rename, delete) without editing `data/` files directly.
- `npm test` scans git-tracked files for live-looking GitHub / API tokens and
  private-key headers (`npm run test:secrets`). CI still runs gitleaks.

### Fixed
- Delegated plan reviews no longer receive the executor prompt that says to
  implement the approved plan. Delegations now carry an explicit `assignment`
  (`review` or `implement`) through MCP, HTTP, persistence, and child prompt
  construction; review assignments use the read-capable Agent tool surface so
  repository inspection does not get cancelled by SDK Plan-mode enforcement.
- Cursor SDK mailbox delivery waits for the run id returned after session
  setup and prompt acceptance. Reading it before asynchronous setup finished
  incorrectly marked accepted parent/child messages as `uncertain`. The
  mailbox card labels that state as delivery unconfirmed and can retry
  `failed` or `uncertain` messages.
- Sidebar chat trees nest each child under its immediate parent. Drag-and-drop
  keeps that parent (`data-parent-id` / the latest drop result) instead of
  walking up to the first non-child, captures the dragged subtree at pointer
  down so stale nest levels cannot swallow later rows, and lists every
  descendant (indent clamps after depth 8). Mailbox replies and parent/child
  history links are pushed live to an open chat (same path as delegation
  cards) and survive history catch-up. The mailbox card shows the sender
  title and updates queued → delivered; `chat_history` now lists those events.
- DeepSeek DSH `workflow` / `agent()` subagents no longer dump `[subagent started]`
  or child errors such as `no adapter registered` into the parent answer. They
  render as `subagent` tool blocks. `lastAssistantMessage` is DSH `ContentBlock[]`
  (plus a string fallback), so a child answer is no longer `[object Object]`.
  Child `session.event` finish/turn-end stays on that block when the final
  message is empty; known adapter/model errors become a `delegation_start` +
  Settings-enabled-model hint. A child turn cannot change the parent run
  status or replace `deepseekSessionId`. `delegation_start` falls back to a
  Settings-enabled variant of the same model id (for example Codex `effort=high`
  → favorite `effort=medium`) and lists those favorites when the model is
  unknown. `model_list(..., enabled_only=true)` is that favorite list
  (`enabled_only` stays false unless asked).
- Finished SDK runs stop the spinner on every Thinking block of that turn, not
  only the last one. A new Thinking block after an answer left the previous
  one spinning in the live view.

- DeepSeek no longer marks a turn `completed` when a rebuilt `dsh` process
  reuses a persisted `sessionId`. That collision returns idle with an empty
  response, so the next prompt after stop, MCP rebuild, or restart looked
  hung. Cretli now drops the id with the process, retries a collision once
  on a fresh session, and surfaces other empty/error turns in the UI.
- DeepSeek chats no longer die on the first prompt with Cordis
  `cannot create effect on inactive context`. The runtime overlay used a DSH
  `!!js` node for the plugin `name`; the loader needs a string file URL, so
  Cretli now writes that overlay the same way as the MCP patch.
- Returning to a hidden PWA or tab refreshes the chat list, so chats created on
  another device, widget, or agent run appear without a manual reload.
- `model_list` for Cursor SDK includes Settings-enabled variants (for example
  Grok 4.6 effort rows) when the live Cursor catalog is not fetched, and
  `delegation_start` resolves a short id such as `grok-4.6` (with optional
  High/Medium) to an enabled variant instead of `MODEL_UNAVAILABLE`.
- Cursor SDK history-isolation evidence no longer treats a `hello.txt`
  filename echo, a still-running Glob/Grep, or a cancelled/timeout call as a
  pass. `ok` needs **completed** native attempts per path (create, resume, and
  a session started before ignore files), distinct hello-file **contents**, a
  production persist fork of the Ask chat that keeps that task, and nested
  **file-glob** ignore inside store directories (not `*` / `**`, which aborted
  nested Glob). `@cursor/sdk` 1.0.30: Glob of the transcript dir completes with
  an empty file list; native Read of ignored jsonl/symlink stays `running`
  with no result (vendor drop, not a pass); native shell can still cat
  stores — not claimed as MCP-only.
- MCP runtime mode is read from the live room (`room.sdkMode` / `chat.sdkMode`),
  not from the snapshot passed into `buildMcpRuntimeContext()`.
- Revoked MCP integration tokens stay invalid after the same session is
  registered again: each restore gets a new incarnation id.
- OpenCode listen ports skip a port already owned by another session instead of
  attaching to whoever is already listening. Concurrent instance starts pick
  and reserve ports on one queue, so two sessions cannot claim the same port.
- MCP tool calls are denied when the live session mode is unavailable; the
  snapshot `mode` is not reused after a getter goes empty.
- A corrupt `mcp-secrets.json` blocks configuration writes instead of being
  treated as an empty secret map.
- MCP tool policy is checked again after `connectExternal()` so a Plan switch
  or disable during connect cannot use the earlier consent.
- MCP Plan enforcement no longer trusts a client-supplied `mode` on the bridge:
  the live session decides, so Plan still blocks writes after a spoofed Agent
  call or a later switch back to Plan.
- MCP secrets and the registry commit together; a `409` no longer leaves a
  partial secret change. OpenCode chats in the same workspace no longer share
  one `cretli_bridge` token. Qwen and CodeBuddy use the managed bridge so they
  receive builtin Cretli tools and the same Plan policy as the other harnesses.
- Build plan in a new agent lists every enabled harness that can start a run
  on the server (OpenCode, OpenRouter, Cursor SDK, CodeBuddy, DeepSeek, Qwen,
  Codex), not only OpenCode.
- A finished SDK chat no longer keeps spinning: Thinking blocks and Activity
  trays from earlier in the run (a run renders one per assistant turn) were
  never finalized because only the last one was tracked per run. Every block of
  a run is now registered, so `runFinished` stops all spinners and marks all
  trays.
- Fork continuation no longer tells the agent to pick up “the previous agent”
  from the newest transcript file. The prompt names the source chat id, the
  copied seq bound, and to load missing context with MCP `chat_show` /
  `chat_history`.
- OpenRouter file tools (`read_file` / `grep` / `list_directory`) refuse
  conversation stores (`agent-transcripts`, `data/chat-history`,
  `data/runtime-home`, `sdk-agent-store`). Cursor glob/grep/read follow
  `.cursorignore` (not only `.gitignore`). Shell access to those paths is still
  harness-specific and not fully blocked.
- The marketing page no longer loads a private LAN widget embed script.
- MCP `chat_history` `from_seq` no longer sends `tail`, so stdio/HTTP clients
  read from the start of the log instead of the newest window. History text is
  capped per event and per page; OpenRouter keeps `next_from_seq` /
  `next_before_seq` in the tool text. `chat_show` and `chat_history` share one
  page selection. Truncated fields continue with `chat_event`. `length` must be a
  positive integer so a truncated read cannot stall. The 8000-character page
  budget includes continue hints, not a fixed chrome reserve. Cursors follow
  scanned seqs, so a page of unrendered events can still continue.

## [0.4.0] - 2026-09-05

### Fixed
- Switching harness from a nested sidebar chat now creates the new chat under
  the same parent instead of making a new folder and moving the current chat
  into it.
- OpenCode Plan no longer stays locked after the user confirms a plan in the
  question UI: Cretli switches to Agent and lifts write permissions before the
  answer is sent, so the same turn can implement instead of repeating the plan
  hint.
- OpenCode permission Once/Always no longer shows `PermissionNotFoundError` after
  the request was already auto-denied. Stale replies are treated as resolved, the
  card closes when the matching tool errors, session permission rules are re-synced
  on each prompt, and the SSE loop stops after room abort (it previously kept
  writing a second event stream).
- OpenCode no longer snaps back to Plan after you switch to Agent mid-run (retries
  and queued prompts used the mode from send time). `session.idle` while a
  question or permission is open no longer ends the turn. Plan bash is asked
  (not blanket-denied) so read-only shell can explore; mutating bash is still
  blocked.
- Plan mode denies mutating tools before execution for OpenCode, Cursor SDK, Qwen,
  CodeBuddy, OpenRouter, and DeepSeek (`canUseTool` / permission / catalog / run abort).
  Codex Plan stays prompt-only and does not abort the turn.
- A later, shorter complete Plan-mode answer now replaces the previous plan file
  instead of being ignored because it was shorter. Progress comments no longer
  append to the plan.
- Stop on a delegated job no longer reports cancelled while the executor may
  still be running; the card stays on Stopping until the run ends.
- Delegation report cards are written to history before they are marked
  delivered, and boot recovery retries a missing card.
- Parent-model report confirmation uses the ids placed in that prompt, not every
  pending report. OpenRouter confirms after the agent loop starts, not before.
- Retry of an old job is blocked while another job for the same planner chat is
  active.
- Production delegation API checks the enabled model catalog. The build-plan
  form shows the approved plan revision and limits harnesses to server-started
  executors. Waiting-for-input updates the parent card.
- WebSocket widget subprotocol no longer bypasses Origin checks on terminal, task, or log
  paths; widget chat and page bridge still require a valid widget access token (iframe chat
  uses the Cretli origin, external embeds must match the token origin).
- `USE_HTTPS=1` no longer falls back to HTTP when TLS key/cert files are missing or invalid;
  startup exits with a remediation message. Use `USE_HTTPS=0` for explicit HTTP.
- Mutating API calls authenticated with the session cookie require `X-Cretli-Csrf`; a 403
  with `csrfRequired: true` refreshes the token once. Logout and session invalidation close
  active cookie-authenticated WebSocket connections.
- Same-host WebSocket Origin checks compare scheme, host, and port. `CRETLI_PUBLIC_ORIGIN`
  identifies the Cretli iframe behind a TLS proxy without trusting `CRETLI_EXTRA_WS_ORIGINS`
  as first-party. `USE_HTTPS=0` in `.env` is honored by the launcher; default certs are
  generated only for HTTPS with the default `data/` paths.

### Added
- `npm test` scans git-tracked files for live-looking GitHub / API tokens and
  private-key headers (`npm run test:secrets`). CI still runs gitleaks.
- Sidebar chats can be **reordered** with a press-and-hold drag (same gesture as
  workspace groups). Hover another chat for ~0.5s (dashed, then solid outline) to
  nest it as a sub-chat; drag among roots to lift it back out. Custom order is
  stored in the browser; the parent link is saved on the chat. Switching harness
  and keeping the previous chat hangs that chat under the new one.
- Chat list polls lightweight agent presence (`GET /api/chats/agent-states`) so an
  executor still shows working or needs-action without an open WebSocket. Finished
  jobs keep an attention badge until **Mark as reviewed** (`POST /api/delegations/:id/ack`);
  opening the executor only clears waiting-for-input. OpenRouter rooms hydrate
  conversation history after dispose so a later continue keeps context. Deleting a
  chat with an active job cancels that job first.
- Disconnected chats in the sidebar use the same muted action-icon size as
  trash/star, with a broken-chain glyph. Connecting uses a yellow blinking
  spinner instead of the “Connecting…” label. An active agent uses a spinning
  cog instead of “Agent working”. Needs-action uses a yellow alert icon.
  Status polls do not restart the spinner animation.

### Changed
- Production webpack uses `hidden-source-map` so map files are not referenced from the
  published bundles. Status-parser unit fixtures live in
  `public/fixtures/status-parser-unit.json` instead of the production parser module.
- `server.js` is a composition root: workspace selection, widget auth HTML,
  client debug log, webpack HMR, and HTTP route registration live in `lib/`.
- Codex and OpenCode chat rooms also use `lib/agent-harness/room-kernel.ts`
  (Codex aborts the in-flight exec turn; OpenCode releases the instance lease
  and SSE subscription). Cursor SDK rooms remain separate.
- Chat model pickers (mode bar and new chat) only list **checked** catalog
  values. Sibling variants and stale ids no longer appear as choices.
- Voice `set_model` is instructed to run immediately when the user names a
  model. `list_models` now returns a short page (optional `query`) instead of
  the full SDK catalog, which was delaying the next Live function call.
- **Analyze current agent** is a sub-chat with empty history, not a conversation
  fork: it only gets the parent chat id and a live status snapshot (no copied
  transcript). The parent stays the subject to diagnose.
- Fork chat no longer auto-sends “continue previous work”. The new chat stays a
  quiet fork; the continue/handoff text is left in the send field and is only
  sent when you submit it (or replace it with your own message). Analyze-agent
  and **Fork chat + this message** still send immediately.

### Fixed
- Delegation and mailbox cards in chat no longer paint the whole report green
  or clip long executor text on both sides (especially on a phone).
- Plan mode allows Codex `web_search` and no longer treats `rg 'a|b|delete'` as a
  mutating pipeline (quoted `|` is not a shell pipe). Incomplete shell starts and
  `$(` / `|` inside `rg` patterns no longer abort the turn; Codex `parsed_cmd` is
  ignored when the real exec argv is present.
- Codex Plan mode no longer aborts the exec turn. Host-side plan-guard heuristics
  were cancelling read-only `rg`/`cat`/`web_search` batches; Plan is prompt-only
  (`danger-full-access` cannot use a read-only sandbox on non-git workspace roots).
- OpenCode plan-mode permission reject no longer leaves an unhandled rejection when the
  instance cannot be created.
- PTY broadcast skips slow clients when the WebSocket buffer exceeds 512 KB.
- WebSocket connections get a 30 s ping keepalive and reject cross-site Origins unless
  they are same-host or listed explicitly in `CRETLI_EXTRA_WS_ORIGINS` (full origin URLs).
  Widget chat and page bridge require a valid widget token; the widget subprotocol alone
  does not grant access to terminal or log streams.
- Corrupt `widget-installations.json` is backed up and replaced instead of crashing every
  request.
- Agent callback tokens are compared with `timingSafeEqual`.
- Task-run resize listeners and debug intervals are cleaned up; Codex replay timers are
  cancelled on disconnect.

### Added
- Plan execution can be **delegated** to another harness/model: prepare the plan
  in Plan mode, then **Build plan → New agent** or `/wykonaj` (`/execute`). Cretli
  copies the approved plan, starts the executor without a browser tab, shows a
  status card in the planner chat, and injects the report into the planner's
  next turn. One active job per planner chat. Stop stays `cancelling` until the
  run actually ends; reports are confirmed only for ids included in that prompt;
  retry respects the parent busy lock.
- `docs/MODERNIZATION_PLAN.md` — phased bugfix and architecture backlog.
- Settings → Harness overview rows can be **reordered** (drag handle). The
  order is stored in settings and used in new chat, the mode bar, and voice.
- Connection dialog has **Reload page** for PWA installs that have no browser
  refresh control.
- Settings → Harness overview shows **enabled/total** models on the right of
  each backend row (checked catalog entries used in new chat and voice).
- Settings → Harness can turn each backend **on/off**. A disabled harness is
  hidden from new chat, the mode bar, and voice (`switch_harness` /
  `list_models`). Existing chats keep working. Voice and pickers only offer
  **checked** models of an enabled harness.
- Voice Live sessions now keep tool timings (`durationMs`, `resultBytes`) and
  OpenAI/Gemini wire events. `GET /api/voice/sessions/:id?diagnose=1` returns
  gap analysis; `GET /api/voice/requests` lists token-mint HTTP timings under
  `data/voice-sessions/http-requests.ndjson`.
- Sidebar workspace groups can be reordered with a press-and-hold drag (mouse
  and touch). The custom order is stored in the browser and survives a reload;
  pinning the active workspace still keeps it at the top.
- PWA update toast (**A new version is available**) can be dismissed with **×**;
  it stays hidden until the next full page reload if the version mismatch remains.
- Desktop sidebar can be **pinned** next to the close button: the drawer stays
  in the left column (header, tabs, and panels start beside it) instead of
  overlaying the chat. Open + pin are stored in the browser and restored on
  refresh; mobile overlay still uses overlay and can close on PWA resume.
- Codex picker now lists **GPT-6 Astra** (`gpt-6-astra`) plus Spark, GPT-5.5,
  and GPT-5.4 Mini in the API-key fallback catalog. ChatGPT plan chats use the
  live account list from `models_cache.json` so models the plan has not rolled
  out yet (often Astra) are not offered.
- Optional `@openai/codex-sdk` (and bundled CLI) bumped to **0.153.4**, which
  includes Astra in the CLI model catalog.
- Plan mode **Build plan** is a compact dropdown: this chat, or a **new agent**
  (new-chat modal for harness + model). The source chat stays in Plan; the new
  chat starts in Agent with a prompt pointing at the approved plan file.

### Fixed
- Voice Live on phones: agent replies now play through a hidden `<audio>` element
  (Chrome was silent on Web Audio / the earpiece). Connect no longer waits on
  `audio.play()` before the WebRTC handshake (that hung on “Connecting…”).
  The bar under the mic is input level, not volume — **Test sound** plays a beep
  on the same output.
- OpenCode no longer leaks a running turn into a newly opened empty chat. One
  server instance broadcasts every workspace session; rooms without their own
  OpenCode session id were accepting those events and writing them to history.
- Plan mode on OpenCode, Codex, DeepSeek, Qwen, CodeBuddy, and OpenRouter now
  persists the plan to `.cursor/plans/cretli-{chatId}.md` and the linked Todo
  after the run (same host-side path as Cursor SDK). Build-plan no longer looks
  for a file the model was not allowed to write.
- Codex ChatGPT 400s (e.g. Astra not on the plan) now show the API message
  instead of `Codex Exec exited with code 1: Reading prompt from stdin...`.
- Codex Plan mode no longer aborts on `/bin/bash -lc` wrappers around read-only
  shell (`pwd`, `rg --files`, `ls`). Codex always wraps exec that way; the plan
  guard now unwraps the inner script and still blocks writes, `edit`, and
  mutating commands.
- Sidebar **Delete chat** now honors **Delete and don't ask again**. The
  preference still cannot skip confirmation while the agent is working; that
  dialog warns that deleting stops the run. Server-side room dispose on chat
  delete already interrupts the process.
- Widget: **New agent** / **+** on a URL-pinned page creates a new chat and keeps
  the send bar visible, instead of reusing the pinned chat or ending on an empty
  Agent pane.
- DeepSeek Harness no longer offers `read_image` on text-only models (Flash/Pro), and `web_fetch` can open local/LAN HTTP(S) URLs instead of failing on private IPs.
- Tasks panel loads `.vscode/tasks.json` from **every** workspace folder (Cursor
  multi-root), instead of stopping at the first file found. Duplicate labels
  are prefixed with the folder name. The list follows the open chat's workspace
  (`GET /api/tasks?workspaceFile=…`) and is refreshed when the Tasks tab opens.
- Importing a `.code-workspace` file now copies its folders into the Cretli overlay
  (relative, absolute, `~`, Windows/`file://` paths). Previously the registry row
  was added with an empty folder list. Workspaces already imported with no overlay
  are filled on the next workspace list load.

## [0.3.0] - 2026-09-04

### Added
- Settings → Workspace folder list can be reordered (up/down). The first folder
  is the workspace root used for Cursor rules, skills, and agents.
- Sidebar drawer is wider on mobile (`min(90vw, 360px)`) and can be dragged to
  resize; the width is remembered per browser.
- Server-side folder/file **picker** (`GET /api/fs/entries`, `POST /api/fs/mkdir`)
  with a reusable `cr-fs-picker` Lit element and a "Browse" button next to path
  fields (Settings → Workspace, first-run workspace step, additional Cursor
  context dirs). The picker can create a new folder in the current directory.
- Workspace actions: **Convert to a Cretli workspace** (a `.code-workspace` entry
  becomes a self-config `cretli:ws:` workspace — folders stay, syncing stops) and
  **Export to `.code-workspace`…** (writes a self-config workspace's enabled folders
  into a new file). `GET /api/workspaces` reports `fileExists` per file workspace.
- Todo cards show which harness and chat created the task, with a link back to that chat.
- Todo plan section renders Markdown with the same preview as Files.
- **Fork chat** in More actions opens the new-chat modal to pick harness and model; the source chat stays open.
- Voice Live tools: switch/list workspaces and folders, list tasks with fuzzy `run_task`,
  archive (`close_chat`) and rename a chat, and `delete_chat` now requires `confirm=true`.
  The panel shows when the coding agent is working after `send_prompt`. Voice can also
  send terminal keys (`send_nav`, including permission Once/Reject), list/set the chat
  model, and switch harness (`switch_harness` requires `confirm=true`; default archives
  the old chat and hands off the transcript). Voice can fork a chat, set chat TTS
  read-aloud (`off`/`final`/`stream`), read the Live session cost, and end voice mode
  by saying so (`end_voice_mode` — not `stop_agent`).
- Voice Live panel has a **Commands** toggle with example spoken phrases
  (chat, workspace, agent, session), kept in sync with the server-pinned tools.
- Release process documented in [docs/RELEASING.md](docs/RELEASING.md) (SemVer,
  Unreleased freeze, and `v*` GitHub tags).

### Fixed
- Codex Plan mode no longer aborts on read-only shell (`ls`, `rg`, `cat`,
  `git status`). It still blocks writes, `edit`, and mutating commands.
- OpenCode session errors (e.g. missing payment method) now show once as an
  error block, instead of a fake Answer plus Error plus a duplicate notice.
- Chat no longer duplicates the last **Answer** bubble after a WS hello/reconnect
  mid-reply. The live assistant block is reused the same way as Thinking.
- PWA again shows **A new version is available** after a webpack rebuild (or a
  waiting service worker). Standalone mode cannot pull-to-refresh, so the banner
  is the reload path; `/__webpack_hmr` is no longer intercepted by the worker.
- Deleting a chat on one device no longer loops `sdkError` / “SDK chat not
  found” on another device that still had it open. The other client stops
  reconnecting and closes the chat locally.
- Mobile/PWA send bar stays in the chat layout (`position: sticky`) instead of
  `position: fixed` inside an `overflow: hidden` panel.
- Saving Chat settings from a non-Chat tab no longer hides the send bar.
  WebKit reported the hidden "Show send field" checkbox as unchecked and wrote
  that to localStorage (`cretli-chat-show-send-field=false`). Existing clients
  ignore that legacy value; hiding the bar now requires an explicit new flag.
- Forked / harness-switch chats no longer paste the inherited transcript
  a second time as one giant user message. The new agent still gets the
  full context; the UI shows a short continuation line.
- Folder picker in Settings → Workspace no longer stays on "Loading…" (Lit
  did not re-render after `/api/fs/entries`). `~` opens the login home, not
  the worktree sandbox `data/runtime-home`; a missing typed path walks up to
  the nearest existing folder.
- Sidebar chat delete shows the same confirmation dialog as the chat menu (the
  modal lived inside `#chat-panel`, so it stayed hidden when another tab was
  active or the drawer covered it).
- Todo status changes persist (`detail.status`); `ready` is labeled as ready to start, not done.
- Agent finish-summary `{"title":…}` JSON is stripped from Todo history.
- Starting an agent from Todo no longer forces Cursor SDK when the task came from OpenCode or OpenRouter.
- The attachment menu no longer shows the "Pick page element" entry in the
  standalone app (page-element picking only works inside the embedded widget),
  instead of rendering it disabled with a "(widget only)" suffix.

### Changed
- **Analyze current agent** opens the same new-chat modal as Fork (folder,
  harness, model) instead of a browser prompt, so the diagnosis can run on a
  different harness. The new agent gets an analysis prompt, not a task handoff.
- Settings → **App** uses sub-tabs like Harness: Appearance, Terminal, Voice,
  and Storage. `/settings/browser` still opens Storage.
- Single env template [`.env.example`](.env.example); SDK key template is
  [`.cretli-sdk.env.example`](.cretli-sdk.env.example).
- npm workspaces: one `npm install` covers `app_front/` (`cretli-front`).
- Backend modules grouped into `lib/sdk/`, `lib/opencode/`, `lib/openrouter/`, `lib/persist/`, `lib/widget/`.
- `.cursor/rules/cretli-system.mdc` is a short English alwaysApply rule;
  full architecture stays in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Agent rules renamed to `cretli-*.mdc`; `npm test` runs every `tests/*.test.js`.
- API/WS errors that were hardcoded in Polish go through [lib/messages.js](lib/messages.js).

### Removed
- Internal launch checklist (`docs/LAUNCH.md`).

## [0.2.0] - 2026-08-26

### Added
- Public product name **Cretli**; OpenCode, OpenRouter, and Cursor SDK documented as
  equal chat backends.
- `NOTICE` and trademark disclaimer (not affiliated with Anysphere/Cursor).
- LAN first-run guard: bind beyond localhost without a password requires
  `CRETLI_SETUP_TOKEN` (server refuses to start otherwise).
- Settings harness wizard showing which backends are installed and configured.
- Login setup-token field when LAN setup is required.
- Dockerfile, `docker-compose.yml`, [docs/INSTALL.md](docs/INSTALL.md),
  and [website/index.html](website/index.html).
- CI job that uninstalls `@cursor/sdk` and runs `test:without-cursor-sdk`.
- Issue forms with a harness dropdown; good-first-issue template.

### Changed
- Default bind is **127.0.0.1** in code (matches README/SECURITY). Use
  `npm run start:lan` / `CRETLI_BIND=0.0.0.0` for LAN.
- `@cursor/sdk` moved to `optionalDependencies`.
- Package name `cretli`, repository URLs `github.com/cretli/cretli`, version `0.2.0`.
- Runtime fallbacks no longer use maintainer home paths; examples use TEST-NET
  (`192.0.2.10`).
- Public docs are English; widget panel strings are i18n.

### Removed
- Internal Polish planning notes from `docs/`.
- Maintainer-only push command details (SSH key paths).

## [0.1.0] - 2026-07-02

### Added
- First public release as open source (MIT).
- Password authentication (scrypt-hashed, signed `HttpOnly` session cookie) with a
  `/login` setup/login page; default bind to `127.0.0.1`.
- [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [.env.example](.env.example),
  GitHub issue/PR templates and CI workflow.
- `docs/ARCHITECTURE.md` (English) describing HTTP/WS, shared sessions and HMR.
- Umbrella `npm test` script.

### Changed
- Server binds to `127.0.0.1` by default; LAN exposure is opt-in via
  `CURSOR_REMOTE_BIND=0.0.0.0`.
- Agent callback endpoints (`/api/set-*-from-agent`) require `AGENT_CALLBACK_TOKEN` when
  the server is exposed on a non-localhost bind.
- File endpoints (`/api/files/entries`, `/api/files/read`) resolve symlinks via
  `realpathSync` to prevent path traversal.
- Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, HSTS
  on HTTPS) and global `uncaughtException`/`unhandledRejection` handlers.
- README rewritten in English.

### Removed
- Internal-only documentation (`DOCS/`), G-Mode agents/rules/scratchpad, private dev
  plans, and one-shot migration scripts.
- Build artifacts (`public/dist/`) from git tracking (now gitignored).

[Unreleased]: https://github.com/cretli/cretli/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/cretli/cretli/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/cretli/cretli/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/cretli/cretli/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/cretli/cretli/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/cretli/cretli/releases/tag/v0.4.0
[0.3.0]: https://github.com/cretli/cretli/releases/tag/v0.3.0
[0.2.0]: https://github.com/cretli/cretli/releases/tag/v0.2.0
[0.1.0]: https://github.com/cretli/cretli/releases/tag/v0.1.0
