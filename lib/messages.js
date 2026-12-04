/**
 * API-side messages (EN default + PL).
 * Language is chosen from the Accept-Language header (EN fallback).
 * The frontend sends Accept-Language matching the user's choice.
 */

const SUPPORTED = ['en', 'pl'];
const DEFAULT_LANG = 'en';

const messages = {
  en: {
    mcpOauth: {
      lang: 'en',
      title: 'Cretli — connect an MCP client',
      heading: 'Allow {client} to use Cretli?',
      intro: 'The MCP client will call Cretli tools in the chosen workspace folder with the chosen mode. It renews its access by itself until you revoke it in Settings → MCP → External clients.',
      redirect: 'After you decide, the browser returns to',
      unnamedClient: 'An MCP client',
      name: 'Name in Settings',
      folder: 'Workspace folder',
      folderHint: 'Absolute path of an existing folder; the client sees only this workspace.',
      mode: 'Mode',
      modeHint: 'Plan is read-only. Agent can change todos and start delegations. Operator also acts for you: approves plans, messages chats, controls the Watcher.',
      mode_plan: 'Plan (read-only)',
      mode_agent: 'Agent',
      mode_operator: 'Operator',
      approve: 'Allow',
      deny: 'Deny',
      expired: 'This authorization request expired or was already used. Start the login again from the MCP client.',
      disabled: 'External MCP access is disabled (Settings → MCP).',
      humanOnly: 'Only a person logged in to Cretli can approve an MCP client, not an agent or the agent Browser panel.',
      deliveredHeading: 'MCP client connected',
      deliveredBody: 'Cretli passed the login to the MCP client on the server machine. Go back to it; you can close this page.',
      deniedHeading: 'Access denied',
      deniedBody: 'The MCP client on the server machine was told that access was denied. You can close this page.',
    },
    workspaceWatcher: {
      restartUnconfirmedTitle: 'Server restart unconfirmed',
      restartUnconfirmedBody: 'Automatic integration could not confirm a server restart. New backend changes may require a manual restart.',
    },
    decisionPush: { yes: 'Yes', no: 'No', title: 'Cretli — decision needed' },
    auth: {
      passwordTooShort: 'Password must be at least 8 characters',
      passwordTooLong: 'Password too long',
      noPassword: 'No password set — open /login',
      loginRequired: 'Login required',
      alreadyConfigured: 'Password is already set',
      invalidSetupToken: 'Invalid setup token',
      setupTokenRequired: 'LAN setup requires CRETLI_SETUP_TOKEN',
      passwordNotSet: 'Password is not set — open /login',
      invalidPassword: 'Incorrect password',
      tooManyAttempts: 'Too many attempts — try again in a moment',
      invalidCsrf: 'Invalid or missing CSRF token — refresh the page and try again',
    },
    integrate: {
      integration_locked: 'Another integration is running in this workspace',
      empty: 'No todo in the selection can be integrated',
      busy: 'A smart merge is already running',
      not_found: 'Integrate batch not found',
      not_active: 'The batch is already finished',
      not_resumable: 'The batch cannot be resumed in its current state',
      agent_busy: 'The batch agent still looks busy; confirm the override to take over',
      liveness_unknown: 'Cannot tell whether the batch agent is still running; confirm the override to take over',
      boundary_unsafe: 'The workspace is not at a safe boundary (unmerged paths, an operation in progress or edits since the entry started)',
      batch_owned: 'The lock belongs to an active batch; abandon the batch instead',
      no_lock: 'No integration lock is held',
      chat_unavailable: 'The agent chat could not be created; nothing was changed',
      invalid_token: 'Invalid or missing batch token',
      stale_epoch: 'This batch was resumed or abandoned; stop',
      descendants_awaiting: 'Subtasks still hold un-merged worktree results; integrate the subtree first',
    },
    callback: {
      invalidToken: 'Invalid or missing token',
      requiredTodoId: 'Required: todoId',
      noFieldsToUpdate: 'No fields to update',
      requiredChatIdTitle: 'Required: chatId, title',
      requiredChatId: 'Required: chatId',
      requiredSummaryOrTitle: 'Required: summary or title',
    },
    chat: {
      notFound: 'Chat not found',
      sdkOnly: 'SDK transport chats only',
      noSdkAgentId: 'No sdkAgentId — send the first message…',
      noApiKey: 'No API key (CURSOR_API_KEY or Settings).',
      noCursorSessionId: 'Chat has no cursorSessionId',
      createFailed: 'Failed to create a session (agent create-chat). {detail}',
      tooLittleContent: 'Too little content in the chat (min. {n} characters). Write something with the agent and try again.',
      missingTextField: 'Missing field: text',
      missingChatId: 'Missing field: chatId',
      forkRequiresMessage: 'Fork requires a message or attachment.',
      forkCopyHistoryFailed: 'Failed to copy chat history.',
      forkRequiresApiKey: 'SDK chat fork requires a configured API key.',
      tempAgentRequiresApiKey:
        'A temporary agent requires an API key: set CURSOR_API_KEY or save the key in Settings (Cursor → Integrations).',
    },
    uploadFile: {
      bodyType: 'Use application/octet-stream', name: 'Invalid file name', tooLarge: 'File too large (max 16 MB)',
      aborted: 'Upload aborted', interrupted: 'Upload interrupted', storage: 'Could not store file', empty: 'Empty file',
    },
    upload: {
      missingBase64: 'Missing base64 field',
      invalidBase64: 'Invalid base64',
      tooLarge: 'Image too large (max 5 MB)',
      tooSmall: 'File too small',
      unsupportedFormat: 'Unsupported image format',
      processFailed: 'Failed to process the image',
      missingFileName: 'Missing file name',
      invalidFileName: 'Invalid file name',
      invalidFilePath: 'Invalid file path',
    },
    files: {
      noWorkspace: 'No workspace folder',
      outsideWorkspace: 'Path outside the workspace',
      notDirOrMissing: 'Not a directory or does not exist',
      missingPath: 'Missing path parameter',
      fileNotFound: 'File does not exist',
      readError: 'Could not preview this file',
      tooLargeForPreview: 'File too large to preview',
    },
    git: {
      noCommand: 'No git command.',
      runError: 'Git run error.',
      noRepo: 'No git repository in the workspace folder.',
      statusError: 'Git status error.',
      diffError: 'Git diff error.',
      unknownAction: 'Unknown git action.',
      missingValue: 'Missing required value (e.g. branch name).',
      executeError: 'Git execution error.',
      branchesError: 'Failed to list branches.',
      workspaceBusy: 'Work is still running in this workspace ({chats} chat run(s), {delegations} delegation(s), {watcher} watcher cycle(s)). Stop it before switching branches.',
      commitBusy: 'Work is still running in this workspace ({chats} chat run(s), {delegations} delegation(s), {watcher} watcher cycle(s)). Commit after it finishes.',
      commitWorktree: 'This folder is a Cretli-managed task worktree; commit it from the task, not by voice.',
    },
    todo: {
      saveError: 'Todo save error',
      repositoryMismatch: 'This todo refers to a different Git repository than its workspace. Move it to the matching workspace or remove the repository reference.',
      conflict: 'The todo changed. Refresh it and try again.',
      reuseInvalid: 'A warm-chat continuation cannot be combined with a new-chat mode.',
      reuseExpectedRevision: 'Refresh the todo before continuing it in an existing chat.',
      reuseNotEligible: 'This chat is no longer eligible for a warm continuation. Start a new chat instead.',
      reuseChatConflict: 'The todo is already linked to a different chat.',
      blockedByTree: 'Complete earlier subtasks and approve the parent plan before starting this task.',
      notFound: 'Item not found',
      titleRequired: 'Title is required',
      titleEmpty: 'Title cannot be empty',
      missingId: 'Missing id',
      limitReached: 'Limit of {n} items reached',
      worktreeDirty: 'The main tree has uncommitted changes. Choose to commit manually, start from HEAD, or start from a snapshot.',
      worktreeBranchCollision: 'The worktree branch already exists. Delete or rename it (or clean up the previous worktree) and start again.',
      worktreePathExists: 'The worktree directory already exists but is not registered to this task. Remove it or choose another name.',
      worktreeMissing: 'The previous worktree is missing. Recreate the execution or clean up the record.',
      worktreeForeign: 'The worktree is not owned by this task (foreign or orphaned). Inspect it by hand before retrying.',
      worktreeOwnerMismatch: 'The worktree ownership marker does not match. Refusing to adopt it.',
      worktreeExternalChange: 'The worktree changed since it was frozen. Inspect it and start a new execution.',
      worktreeMixing: 'This tree already has a live worktree under a different key (a manual root or a Watcher leaf). Mixing is not supported; finish or clean up the existing worktree first.',
      worktreeDiskLow: 'Not enough free disk space to create a new worktree. Clean up finished worktrees or lower worktree.minFreeGb.',
      worktreeBusy: 'The worktree is busy (preparing or active). Try again once the execution closes.',
      worktreeUnaccepted: 'The worktree result is not integrated and needs an explicit discard confirmation.',
      worktreeNotGit: 'The workspace is not a Git repository, so worktree mode is unavailable.',
      worktreeGitOwnership: 'Git refused the workspace repository because another user owns it. Run Cretli as the repository owner or add the folder to git safe.directory.',
      worktreeConfigInvalid: 'The watcher policy has no valid worktree layout. Configure the worktree settings first.',
      worktreeModeInvalid: 'Invalid execution mode for the tree root.',
      worktreePrepareFailed: 'The worktree prepare step failed. Check the prepare command and try again.',
      worktreeReuseMismatch: 'The linked chat already runs in a different execution folder; start a fresh chat instead.',
      worktreeReuseBusy: 'The linked chat has a live run; stop it before its execution folder can be re-pointed.',
      worktreeFrozen: 'This task tree already owns a worktree, so project mode was not applied. Start with release_worktree=true to move it back to the project folder.',
      worktreeDeleteBlocked: 'This task tree still owns a live worktree. Finish or clean it up before deleting, or pass force to discard it.',
      worktreeReparentBlocked: 'This task tree still owns a live worktree; moving it would orphan that worktree. Finish or clean it up first.',
    },
    tasks: {
      noRunId: 'Missing runId',
      runNotFound: 'Run not found',
      schedulesRequired: 'schedules (array) required',
      workspaceNotFound: 'Workspace not found',
      noTasksFile: 'No .vscode/tasks.json in the workspace.',
      taskNotFound: 'Task "{name}" not found in .vscode/tasks.json',
      runFailed: 'Run error: {detail}',
    },
    pty: {
      sessionEnded: '[Session ended.]',
      taskFinished: '[Task finished.]',
      agentFinished: '[Agent finished.]',
      buildFinished: '[Build finished.]',
      noAgents: 'No agents in .cursor/agents',
    },
    sdk: {
      noApiKey: 'No API key: set CURSOR_API_KEY or save the key in Settings…',
      chatNotFound: 'No SDK chat found for this session.',
      noWorkspaceDir: 'No working directory (workspace / workspaceFolder).',
      activeRunDetected: 'Active run detected. Trying to unlock the session and retry.',
      planBlocked: 'Plan mode blocked execution. The agent should prepare a plan instead of implementing. Switch to Agent to apply changes.',
    },
    generic: {
      invalidAction: 'Invalid action',
      forbidden: 'Access denied',
    },
    widget: {
      endpointUnavailable: 'Endpoint unavailable in a widget session',
      invalidChatId: 'Invalid chat id',
      chatOutOfScope: 'Chat is outside the widget scope',
      invalidOrExpiredSession: 'Invalid or expired widget session',
      invalidSession: 'Invalid widget session',
      pageBridgeAuthMissing: 'Page bridge authorization missing',
      pageBridgeAuthInvalid: 'Invalid page bridge authorization',
      pageBridgeAccessDenied: 'No access to page bridge',
    },
    dev: {
      restartInProgress: 'Server restart is already in progress.',
      restartDisabled: 'In-process restart is disabled in production. Restart the Cretli process or container.',
      restartActiveDelegations: 'Delegations are still running. A restart interrupts them; wait for them to finish or restart anyway with force.',
      restartActiveDelegationsUnknown: 'Could not verify active delegations. Try again before restarting the server.',
    },
    fs: {
      notFound: 'That path does not exist on the server.',
      notDir: 'That path is not a folder.',
      readError: 'Could not read that folder.',
      invalidName: 'Invalid folder name.',
      exists: 'A folder with that name already exists.',
      permission: 'No permission to create a folder here.',
      mkdirError: 'Could not create that folder.',
    },
    settings: {
      sdkTimeoutInvalid: 'SDK timeout must be a whole number of seconds from 15 to 86400.',
      workspacePathInvalid: 'That path is not a folder or a .code-workspace file.',
      todoHomeShared: 'Another workspace already uses that folder for its todo list; pick a different folder.',
      workspaceFileNotInRegistry: 'That workspace file is not in the Cretli workspace list.',
      workspaceAlreadyImported: 'That .code-workspace file was already imported. Confirm to import it again as a separate workspace.',
      workspaceRefreshUnavailable: 'This workspace was not imported from a readable .code-workspace file.',
    },
    claude: {
      backgroundTasksRunning: 'Background tasks still running: {count}. The chat continues on its own when they finish.',
    },
    update: {
      noRepo: 'This install is not a git clone. Update from Settings is unavailable.',
      busy: 'An update is already running.',
      activeRuns: 'A run is still in progress. Wait for it to finish before updating.',
      activeRunsUnknown: 'Could not verify active runs. Try again before updating or installing.',
      restartInProgress: 'A server restart is already scheduled. Try the update after the restart.',
      notAcceptingRuns: 'An update or install is in progress. New runs are not accepted until it finishes.',
    },
    decisions: {
      plan: {
        what: 'Plan of todo "{title}" is waiting for approval. Approval opens the plan gate for the whole subtree.',
        done: 'Plan draft written (revision {revision}, {chars} characters). Plan review: {review}.',
        remaining: 'A human approves or rejects the plan. Until then no leaf under this todo starts.',
        risk: 'High, irreversible: approval lets the Watcher start implementation on every leaf of the subtree. Human-only: no gesture, push token, timeout or automatic decision.',
        reviewPassed: 'An independent plan review passed.',
        reviewMissing: 'No passing independent plan review recorded.',
        approveLabel: 'Approve plan',
        approveEffect: 'Approves this plan revision; the Watcher may start the subtree leaves. Cannot be undone from the card.',
        rejectLabel: 'Reject plan',
        rejectEffect: 'Leaves the plan unapproved and notes the rejection; no new card for this revision, a revised plan gets a new one.',
        title: 'Approve plan: {title}',
      },
      integration: {
        what: 'Todo "{title}" waits for integration confirmation (state {state}).',
        sourceCommit: 'Source commit {commit}.',
        noSourceCommit: 'No source commit recorded.',
        applied: 'Applied to the working directory at {at}.',
        codeReview: 'Code review: {review}.',
        defaultTarget: 'the integration target',
        remaining: 'A human confirms that the change is on {target}, marks it as needing no code, or rejects it for a retry.',
        risk: 'High, irreversible: confirmation attests the change is integrated and closes the todo. Human-only: no gesture, push token, timeout or automatic decision.',
        reviewPassed: 'An independent code review passed.',
        reviewMissing: 'No passing independent code review recorded.',
        confirmLabel: 'Confirm integration',
        confirmEffect: 'Attests the verified code change is integrated; the todo can close. Cannot be undone from the card.',
        rejectLabel: 'Reject integration',
        rejectEffect: 'Marks the integration rejected and returns the todo for a retry.',
        noCodeLabel: 'No code changes',
        noCodeEffect: 'Attests that no code change is needed; the todo can close without a commit.',
        title: 'Integrate: {title}',
      },
      watcher: {
        whatLimit: 'The Watcher cycle is blocked by a harness usage limit{harness}: {message}',
        what: 'The Watcher cycle is blocked and needs a human answer: {message}',
        noMessage: 'no message',
        done: 'The orchestrator closed the cycle as blocked/needs_human{todos}.',
        doneTodos: ' for {titles}',
        remaining: 'Your answer is delivered to the orchestrator chat, which continues the work; until then the leaf stays parked.',
        riskLimit: 'Medium: retrying the same harness before the limit resets fails again; switching harness changes model, cost and review independence.',
        risk: 'Medium: options describe work for the orchestrator; nothing runs on the server until it acts on your answer.',
        title: 'Watcher needs your decision',
        fallbackReplyLabel: 'Reply in chat',
        fallbackReplyEffect: 'Sends your answer to the source chat',
        fallbackDeferLabel: 'Defer',
        fallbackDeferEffect: 'Tells the chat to defer the work',
        fallbackWhy: 'A human answer is needed.',
      },
      rescope: {
        what: 'Delegation {id} was cancelled, but its executor has not confirmed that it stopped; the delegation slot stays occupied.',
        done: 'Cancellation requested; the slot is held as cancel_unconfirmed (delegation revision {revision}).',
        remaining: 'Check that the executor process stopped, then confirm to release the slot, or keep waiting.',
        risk: 'Medium: confirming while the executor still runs lets another implementer write the same worktree concurrently.',
        confirmEffect: 'Releases the delegation slot; a new implement/fix may start. Only correct when the executor has really stopped.',
        waitEffect: 'Keeps the slot occupied; this card revision is dismissed and nothing else changes.',
      },
    },
  },
  pl: {
    mcpOauth: {
      lang: 'pl',
      title: 'Cretli — połączenie klienta MCP',
      heading: 'Zezwolić {client} na dostęp do Cretli?',
      intro: 'Klient MCP będzie wywoływał narzędzia Cretli w wybranym folderze workspace i w wybranym trybie. Sam odnawia dostęp, dopóki nie cofniesz go w Ustawienia → MCP → Klienci zewnętrzni.',
      redirect: 'Po decyzji przeglądarka wróci do',
      unnamedClient: 'klientowi MCP',
      name: 'Nazwa w Ustawieniach',
      folder: 'Folder workspace',
      folderHint: 'Bezwzględna ścieżka istniejącego folderu; klient widzi tylko ten workspace.',
      mode: 'Tryb',
      modeHint: 'Plan tylko czyta. Agent może zmieniać todo i startować delegacje. Operator działa też w Twoim imieniu: zatwierdza plany, pisze do chatów, steruje Strażnikiem.',
      mode_plan: 'Plan (tylko odczyt)',
      mode_agent: 'Agent',
      mode_operator: 'Operator',
      approve: 'Zezwól',
      deny: 'Odmów',
      expired: 'To żądanie autoryzacji wygasło albo zostało już użyte. Zacznij logowanie ponownie z klienta MCP.',
      disabled: 'Dostęp zewnętrzny MCP jest wyłączony (Ustawienia → MCP).',
      humanOnly: 'Klienta MCP może zatwierdzić tylko osoba zalogowana w Cretli, nie agent ani panel Browser sterowany przez agenta.',
      deliveredHeading: 'Klient MCP połączony',
      deliveredBody: 'Cretli przekazał logowanie klientowi MCP na maszynie serwera. Wróć do niego; tę stronę możesz zamknąć.',
      deniedHeading: 'Odmówiono dostępu',
      deniedBody: 'Klient MCP na maszynie serwera dostał informację o odmowie. Tę stronę możesz zamknąć.',
    },
    workspaceWatcher: {
      restartUnconfirmedTitle: 'Nie potwierdzono restartu serwera',
      restartUnconfirmedBody: 'Automatyczna integracja nie potwierdziła restartu serwera. Nowe zmiany backendu mogą wymagać ręcznego restartu.',
    },
    decisionPush: { yes: 'Tak', no: 'Nie', title: 'Cretli — potrzebna decyzja' },
    auth: {
      passwordTooShort: 'Hasło musi mieć min. 8 znaków',
      passwordTooLong: 'Hasło za długie',
      noPassword: 'Brak hasła — ustaw przez /login',
      loginRequired: 'Wymagane zalogowanie',
      alreadyConfigured: 'Hasło jest już ustawione',
      invalidSetupToken: 'Nieprawidłowy token instalacyjny',
      setupTokenRequired: 'Konfiguracja w LAN wymaga CRETLI_SETUP_TOKEN',
      passwordNotSet: 'Hasło nie zostało ustawione — otwórz /login',
      invalidPassword: 'Nieprawidłowe hasło',
      tooManyAttempts: 'Zbyt wiele prób — spróbuj za chwilę',
      invalidCsrf: 'Brak lub nieprawidłowy token CSRF — odśwież stronę i spróbuj ponownie',
    },
    integrate: {
      integration_locked: 'W tym workspace trwa inna integracja',
      empty: 'Żaden todo z zaznaczenia nie nadaje się do integracji',
      busy: 'Smart merge już trwa',
      not_found: 'Nie znaleziono paczki integracji',
      not_active: 'Paczka jest już zakończona',
      not_resumable: 'Paczki nie można wznowić w jej obecnym stanie',
      agent_busy: 'Agent paczki wygląda na zajętego; potwierdź przejęcie',
      liveness_unknown: 'Nie wiadomo, czy agent paczki jeszcze działa; potwierdź przejęcie',
      boundary_unsafe: 'Workspace nie jest w bezpiecznym punkcie (niescalone ścieżki, operacja w toku lub zmiany po starcie wpisu)',
      batch_owned: 'Blokadę trzyma aktywna paczka; porzuć paczkę',
      no_lock: 'Brak aktywnej blokady integracji',
      chat_unavailable: 'Nie udało się utworzyć czatu agenta; nic nie zostało zmienione',
      invalid_token: 'Nieprawidłowy lub brakujący token paczki',
      stale_epoch: 'Paczka została wznowiona lub porzucona; zatrzymaj się',
      descendants_awaiting: 'Podzadania mają jeszcze niescalone wyniki z worktree; najpierw zintegruj poddrzewo',
    },
    callback: {
      invalidToken: 'Brak lub nieprawidłowy token',
      requiredTodoId: 'Wymagane: todoId',
      noFieldsToUpdate: 'Brak pól do aktualizacji',
      requiredChatIdTitle: 'Wymagane: chatId, title',
      requiredChatId: 'Wymagane: chatId',
      requiredSummaryOrTitle: 'Wymagane: summary lub title',
    },
    chat: {
      notFound: 'Czat nie znaleziony',
      sdkOnly: 'Tylko czaty z transportem SDK',
      noSdkAgentId: 'Brak sdkAgentId — wyślij pierwszą wiadomość…',
      noApiKey: 'Brak klucza API (CURSOR_API_KEY lub Ustawienia).',
      noCursorSessionId: 'Czat nie ma cursorSessionId',
      createFailed: 'Nie udało się utworzyć sesji (agent create-chat). {detail}',
      tooLittleContent: 'Za mało treści w czacie (min. {n} znaków). Napisz coś z agentem i spróbuj ponownie.',
      missingTextField: 'Brak pola text',
      missingChatId: 'Brak pola chatId',
      forkRequiresMessage: 'Fork wymaga wiadomości lub załącznika.',
      forkCopyHistoryFailed: 'Nie udało się skopiować historii czatu.',
      forkRequiresApiKey: 'Fork czatu SDK wymaga skonfigurowanego klucza API.',
      tempAgentRequiresApiKey:
        'Tymczasowy agent wymaga klucza API: ustaw CURSOR_API_KEY lub zapisz klucz w Ustawieniach (Cursor → Integrations).',
    },
    uploadFile: {
      bodyType: 'Użyj application/octet-stream', name: 'Nieprawidłowa nazwa pliku', tooLarge: 'Plik jest za duży (maks. 16 MB)',
      aborted: 'Przerwano przesyłanie', interrupted: 'Przesyłanie zostało przerwane', storage: 'Nie udało się zapisać pliku', empty: 'Pusty plik',
    },
    upload: {
      missingBase64: 'Brak pola base64',
      invalidBase64: 'Nieprawidłowy base64',
      tooLarge: 'Obraz za duży (max 5 MB)',
      tooSmall: 'Plik za mały',
      unsupportedFormat: 'Nieobsługiwany format obrazu',
      processFailed: 'Nie udało się przetworzyć obrazu',
      missingFileName: 'Brak nazwy pliku',
      invalidFileName: 'Nieprawidłowa nazwa pliku',
      invalidFilePath: 'Nieprawidłowa ścieżka pliku',
    },
    files: {
      noWorkspace: 'Brak katalogu workspace',
      outsideWorkspace: 'Ścieżka poza workspace',
      notDirOrMissing: 'Nie katalog lub nie istnieje',
      missingPath: 'Brak parametru path',
      fileNotFound: 'Plik nie istnieje',
      readError: 'Nie udało się wyświetlić pliku',
      tooLargeForPreview: 'Plik za duży do podglądu',
    },
    git: {
      noCommand: 'Brak polecenia git.',
      runError: 'Błąd uruchomienia git.',
      noRepo: 'Brak repozytorium git w katalogu workspace.',
      statusError: 'Błąd git status.',
      diffError: 'Błąd git diff.',
      unknownAction: 'Nieznana akcja git.',
      missingValue: 'Brak wymaganej wartości (np. nazwa gałęzi).',
      executeError: 'Błąd wykonania git.',
      branchesError: 'Nie udało się pobrać listy gałęzi.',
      workspaceBusy: 'W tym workspace nadal trwa praca ({chats} uruchomienie(nia) czatu, {delegations} delegacje, {watcher} cykl(e) watchera). Zatrzymaj ją przed przełączeniem gałęzi.',
      commitBusy: 'W tym workspace nadal trwa praca ({chats} uruchomienie(nia) czatu, {delegations} delegacje, {watcher} cykl(e) watchera). Zatwierdź zmiany po jej zakończeniu.',
      commitWorktree: 'Ten folder to worktree zadania zarządzany przez Cretli; zatwierdź go z poziomu zadania, nie głosem.',
    },
    todo: {
      saveError: 'Błąd zapisu Todo',
      repositoryMismatch: 'To todo wskazuje inne repozytorium Git niż jego workspace. Przenieś je do właściwego workspace albo usuń to odwołanie.',
      conflict: 'Todo zostało zmienione. Odśwież je i spróbuj ponownie.',
      reuseInvalid: 'Kontynuacji w ciepłym czacie nie można łączyć z trybem nowego czatu.',
      reuseExpectedRevision: 'Odśwież todo przed kontynuacją w istniejącym czacie.',
      reuseNotEligible: 'Ten czat nie kwalifikuje się już do ciepłej kontynuacji. Uruchom nowy czat.',
      reuseChatConflict: 'Todo jest już powiązane z innym czatem.',
      blockedByTree: 'Najpierw ukończ wcześniejsze podzadania i zatwierdź plan rodzica.',
      notFound: 'Nie znaleziono pozycji',
      titleRequired: 'Tytuł jest wymagany',
      titleEmpty: 'Tytuł nie może być pusty',
      missingId: 'Brak id',
      limitReached: 'Limit {n} pozycji',
      worktreeDirty: 'Główne drzewo ma niezacommitowane zmiany. Zacommituj je ręcznie, rozpocznij z HEAD albo utwórz migawkę.',
      worktreeBranchCollision: 'Gałąź worktree już istnieje. Usuń ją lub zmień nazwę (albo posprzątaj poprzedni worktree) i spróbuj ponownie.',
      worktreePathExists: 'Katalog worktree już istnieje, ale nie jest zarejestrowany dla tego zadania. Usuń go lub wybierz inną nazwę.',
      worktreeMissing: 'Poprzedni worktree zniknął. Utwórz nowe wykonanie albo posprzątaj rekord.',
      worktreeForeign: 'Worktree nie należy do tego zadania (obcy lub osierocony). Sprawdź go ręcznie przed ponowną próbą.',
      worktreeOwnerMismatch: 'Znacznik właściciela worktree się nie zgadza. Odmowa przejęcia.',
      worktreeExternalChange: 'Worktree zmienił się od zamrożenia. Sprawdź go i rozpocznij nowe wykonanie.',
      worktreeMixing: 'To drzewo ma już żywy worktree pod innym kluczem (ręczny root albo liść Watchera). Mieszanie jest nieobsługiwane; najpierw ukończ lub posprzątaj istniejący worktree.',
      worktreeDiskLow: 'Za mało wolnego miejsca na dysku, aby utworzyć nowy worktree. Posprzątaj zakończone worktree lub obniż worktree.minFreeGb.',
      worktreeBusy: 'Worktree jest zajęty (przygotowanie lub aktywne wykonanie). Spróbuj, gdy wykonanie się zamknie.',
      worktreeUnaccepted: 'Wynik worktree nie jest zintegrowany i wymaga wyraźnego potwierdzenia odrzucenia.',
      worktreeNotGit: 'Workspace nie jest repozytorium Git, więc tryb worktree jest niedostępny.',
      worktreeGitOwnership: 'Git odrzucił repozytorium workspace, bo należy do innego użytkownika. Uruchom Cretli jako właściciel repozytorium albo dodaj folder do git safe.directory.',
      worktreeConfigInvalid: 'Polityka watchera nie ma poprawnego układu worktree. Najpierw skonfiguruj ustawienia worktree.',
      worktreeModeInvalid: 'Nieprawidłowy tryb wykonania dla korzenia drzewa.',
      worktreePrepareFailed: 'Krok przygotowania worktree nie powiódł się. Sprawdź komendę przygotowania i spróbuj ponownie.',
      worktreeReuseMismatch: 'Powiązany czat działa w innym folderze wykonania; uruchom nowy czat.',
      worktreeReuseBusy: 'Powiązany czat ma żywy run; zatrzymaj go, zanim folder wykonania zostanie przepięty.',
      worktreeFrozen: 'To drzewo zadań ma już worktree, więc tryb project nie został zastosowany. Uruchom z release_worktree=true, aby przenieść je z powrotem do katalogu projektu.',
      worktreeDeleteBlocked: 'To drzewo zadań ma żywy worktree. Ukończ go lub posprzątaj przed usunięciem albo wymuś usunięcie.',
      worktreeReparentBlocked: 'To drzewo zadań ma żywy worktree; przeniesienie go osierociłoby worktree. Ukończ go lub posprzątaj najpierw.',
    },
    tasks: {
      noRunId: 'Brak runId',
      runNotFound: 'Run nie znaleziony',
      schedulesRequired: 'schedules (array) wymagane',
      workspaceNotFound: 'Workspace nie znaleziony',
      noTasksFile: 'Brak .vscode/tasks.json w workspace.',
      taskNotFound: 'Brak zadania „{name}” w .vscode/tasks.json',
      runFailed: 'Błąd uruchomienia: {detail}',
    },
    pty: {
      sessionEnded: '[Sesja zakończona.]',
      taskFinished: '[Zadanie zakończone.]',
      agentFinished: '[Agent zakończony.]',
      buildFinished: '[Budowanie zakończone.]',
      noAgents: 'Brak agentów w .cursor/agents',
    },
    sdk: {
      noApiKey: 'Brak klucza API: ustaw CURSOR_API_KEY lub zapisz klucz w Ustawieniach…',
      chatNotFound: 'Nie znaleziono czatu SDK dla tej sesji.',
      noWorkspaceDir: 'Brak katalogu roboczego (workspace / workspaceFolder).',
      activeRunDetected: 'Wykryto aktywny run. Próbuję odblokować sesję i ponowić.',
      planBlocked: 'Tryb Plan zablokował wykonanie. Zamiast implementacji agent ma przygotować plan. Przełącz na Agent, aby wdrażać zmiany.',
    },
    generic: {
      invalidAction: 'Nieprawidłowa akcja',
      forbidden: 'Brak lub nieprawidłowy token',
    },
    widget: {
      endpointUnavailable: 'Endpoint niedostępny w sesji widgetu',
      invalidChatId: 'Nieprawidłowy identyfikator czatu',
      chatOutOfScope: 'Czat jest poza zakresem widgetu',
      invalidOrExpiredSession: 'Nieprawidłowa lub wygasła sesja widgetu',
      invalidSession: 'Nieprawidłowa sesja widgetu',
      pageBridgeAuthMissing: 'Brak autoryzacji bridge strony',
      pageBridgeAuthInvalid: 'Nieprawidłowa autoryzacja bridge strony',
      pageBridgeAccessDenied: 'Brak dostępu do bridge strony',
    },
    dev: {
      restartInProgress: 'Restart serwera jest już w toku.',
      restartDisabled: 'Restart w procesie jest wyłączony w produkcji. Zrestartuj proces lub kontener Cretli.',
      restartActiveDelegations: 'Delegacje nadal działają. Restart je przerwie; poczekaj na ich zakończenie albo zrestartuj mimo to z force.',
      restartActiveDelegationsUnknown: 'Nie udało się sprawdzić aktywnych delegacji. Spróbuj ponownie przed restartem serwera.',
    },
    fs: {
      notFound: 'Ta ścieżka nie istnieje na serwerze.',
      notDir: 'Ta ścieżka nie jest katalogiem.',
      readError: 'Nie udało się odczytać tego katalogu.',
      invalidName: 'Nieprawidłowa nazwa folderu.',
      exists: 'Folder o tej nazwie już istnieje.',
      permission: 'Brak uprawnień, żeby utworzyć tu folder.',
      mkdirError: 'Nie udało się utworzyć folderu.',
    },
    settings: {
      sdkTimeoutInvalid: 'Timeout SDK musi być pełną liczbą sekund od 15 do 86400.',
      workspacePathInvalid: 'Ta ścieżka nie jest katalogiem ani plikiem .code-workspace.',
      todoHomeShared: 'Inny workspace używa już tego folderu na swoją listę todo; wybierz inny folder.',
      workspaceFileNotInRegistry: 'Ten plik workspace nie jest na liście Cretli.',
      workspaceAlreadyImported: 'Ten plik .code-workspace został już zaimportowany. Potwierdź, aby zaimportować go ponownie jako osobny workspace.',
      workspaceRefreshUnavailable: 'Ten workspace nie pochodzi z czytelnego pliku .code-workspace.',
    },
    claude: {
      backgroundTasksRunning: 'Zadania w tle wciąż działają: {count}. Chat wznowi się sam, gdy się skończą.',
    },
    update: {
      noRepo: 'Ta instalacja nie jest klonem gita. Aktualizacja z Ustawień jest niedostępna.',
      busy: 'Aktualizacja już trwa.',
      activeRuns: 'Uruchomienie nadal trwa. Poczekaj na jego zakończenie przed aktualizacją.',
      activeRunsUnknown: 'Nie udało się sprawdzić aktywnych uruchomień. Spróbuj ponownie przed aktualizacją.',
      restartInProgress: 'Restart serwera jest już zaplanowany. Zaktualizuj po restarcie.',
      notAcceptingRuns: 'Trwa aktualizacja lub instalacja. Nowe uruchomienia nie są przyjmowane do jej zakończenia.',
    },
    decisions: {
      plan: {
        what: 'Plan todo „{title}” czeka na zatwierdzenie. Zatwierdzenie otwiera bramkę planu dla całego poddrzewa.',
        done: 'Szkic planu zapisany (rewizja {revision}, {chars} znaków). Review planu: {review}.',
        remaining: 'Człowiek zatwierdza albo odrzuca plan. Do tego czasu żaden liść pod tym todo nie startuje.',
        risk: 'Wysokie, nieodwracalne: zatwierdzenie pozwala Watcherowi uruchomić implementację na każdym liściu poddrzewa. Tylko człowiek: bez gestu, tokenu push, limitu czasu ani decyzji automatycznej.',
        reviewPassed: 'Niezależne review planu zakończyło się PASS.',
        reviewMissing: 'Brak zaliczonego niezależnego review planu.',
        approveLabel: 'Zatwierdź plan',
        approveEffect: 'Zatwierdza tę rewizję planu; Watcher może uruchomić liście poddrzewa. Nie da się tego cofnąć z karty.',
        rejectLabel: 'Odrzuć plan',
        rejectEffect: 'Plan zostaje niezatwierdzony, odrzucenie jest odnotowane; ta rewizja nie dostanie nowej karty, poprawiony plan dostanie nową.',
        title: 'Zatwierdź plan: {title}',
      },
      integration: {
        what: 'Todo „{title}” czeka na potwierdzenie integracji (stan {state}).',
        sourceCommit: 'Commit źródłowy {commit}.',
        noSourceCommit: 'Brak zapisanego commita źródłowego.',
        applied: 'Zastosowane w katalogu roboczym {at}.',
        codeReview: 'Review kodu: {review}.',
        defaultTarget: 'docelowej gałęzi integracji',
        remaining: 'Człowiek potwierdza, że zmiana jest na {target}, oznacza, że kod nie jest potrzebny, albo odrzuca ją do ponowienia.',
        risk: 'Wysokie, nieodwracalne: potwierdzenie poświadcza, że zmiana jest zintegrowana, i zamyka todo. Tylko człowiek: bez gestu, tokenu push, limitu czasu ani decyzji automatycznej.',
        reviewPassed: 'Niezależne review kodu zakończyło się PASS.',
        reviewMissing: 'Brak zaliczonego niezależnego review kodu.',
        confirmLabel: 'Potwierdź integrację',
        confirmEffect: 'Poświadcza, że zweryfikowana zmiana jest zintegrowana; todo może się zamknąć. Nie da się tego cofnąć z karty.',
        rejectLabel: 'Odrzuć integrację',
        rejectEffect: 'Oznacza integrację jako odrzuconą i zwraca todo do ponowienia.',
        noCodeLabel: 'Bez zmian w kodzie',
        noCodeEffect: 'Poświadcza, że zmiana w kodzie nie jest potrzebna; todo może się zamknąć bez commita.',
        title: 'Integracja: {title}',
      },
      watcher: {
        whatLimit: 'Cykl Watchera zablokował limit użycia harnessu{harness}: {message}',
        what: 'Cykl Watchera jest zablokowany i potrzebuje odpowiedzi człowieka: {message}',
        noMessage: 'brak komunikatu',
        done: 'Orkiestrator zamknął cykl jako blocked/needs_human{todos}.',
        doneTodos: ' dla {titles}',
        remaining: 'Twoja odpowiedź trafi do czatu orkiestratora, który kontynuuje pracę; do tego czasu liść czeka.',
        riskLimit: 'Średnie: ponowienie na tym samym harnessie przed resetem limitu znów się nie uda; zmiana harnessu zmienia model, koszt i niezależność review.',
        risk: 'Średnie: opcje opisują pracę dla orkiestratora; nic nie uruchamia się na serwerze, dopóki nie zareaguje na Twoją odpowiedź.',
        title: 'Watcher potrzebuje Twojej decyzji',
        fallbackReplyLabel: 'Odpowiedz w czacie',
        fallbackReplyEffect: 'Przekaż odpowiedź do czatu źródłowego',
        fallbackDeferLabel: 'Odłóż',
        fallbackDeferEffect: 'Przekaż do czatu decyzję o odłożeniu pracy',
        fallbackWhy: 'Potrzebna jest odpowiedź człowieka.',
      },
      rescope: {
        what: 'Delegacja {id} została anulowana, ale jej wykonawca nie potwierdził zatrzymania; slot delegacji pozostaje zajęty.',
        done: 'Zażądano anulowania; slot jest trzymany jako cancel_unconfirmed (rewizja delegacji {revision}).',
        remaining: 'Sprawdź, czy proces wykonawcy się zatrzymał, potem potwierdź zwolnienie slotu albo czekaj dalej.',
        risk: 'Średnie: potwierdzenie, gdy wykonawca nadal działa, pozwala innemu implementerowi pisać jednocześnie w tym samym worktree.',
        confirmEffect: 'Zwalnia slot delegacji; może wystartować nowy implement/fix. Poprawne tylko wtedy, gdy wykonawca naprawdę się zatrzymał.',
        waitEffect: 'Slot pozostaje zajęty; ta rewizja karty zostaje odrzucona i nic innego się nie zmienia.',
      },
    },
  },
};

/** @param {import('http').IncomingMessage} req */
export function pickLang(req) {
  try {
    const header = String(req?.headers?.['accept-language'] || '').toLowerCase();
    if (!header) return DEFAULT_LANG;
    for (const part of header.split(',')) {
      const tag = part.split(';')[0].trim();
      const base = tag.split('-')[0];
      if (SUPPORTED.includes(base)) return base;
    }
  } catch {}
  return DEFAULT_LANG;
}

/**
 * @param {import('http').IncomingMessage | null} req
 * @param {string} key e.g. 'auth.invalidPassword'
 * @param {Record<string, string|number>} [vars]
 * @returns {string}
 */
export function msg(req, key, vars = null) {
  const lang = pickLang(req);
  const dict = messages[lang] || messages[DEFAULT_LANG];
  let str = lookup(dict, key);
  if (str === undefined) str = lookup(messages[DEFAULT_LANG], key);
  if (str === undefined) return key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.split(`{${k}}`).join(String(v));
    }
  }
  return str;
}

/**
 * Like `msg`, for an explicit language instead of a request (background work: Watcher cycles,
 * decision cards). Unknown languages use English.
 *
 * @param {string} lang
 * @param {string} key
 * @param {Record<string, string|number>} [vars]
 * @returns {string}
 */
export function msgLang(lang, key, vars = null) {
  const dict = messages[SUPPORTED.includes(lang) ? lang : DEFAULT_LANG];
  let str = lookup(dict, key);
  if (str === undefined) str = lookup(messages[DEFAULT_LANG], key);
  if (str === undefined) return key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.split(`{${k}}`).join(String(v));
    }
  }
  return str;
}

function lookup(dict, key) {
  const parts = key.split('.');
  let cur = dict;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
    else return undefined;
  }
  return typeof cur === 'string' ? cur : undefined;
}
