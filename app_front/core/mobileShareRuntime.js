import { createMobileShareFlow, mobileComposer } from './mobileShare.js';
import { chooseMobileShare } from './mobileShareDialog.js';
import { t } from '../i18n/index.js';

/** A share from the Android bubble names its project: it gets a new chat there instead of the chat question. */
async function createProjectChat(workspaceId, origin, win) {
  const [{ createVoiceChat }, { chatHost }] = await Promise.all([
    import('../features/chat/services/voiceWorkspaces.js'), import('../features/chat/services/chatHost.js'),
  ]);
  // The app may start for this very share, before the chat panel has registered its functions.
  for (let tries = 0; tries < 200 && !chatHost.loadWorkspaces; tries++) {
    await new Promise((resolve) => win.setTimeout(resolve, 50));
  }
  const created = await createVoiceChat({ workspaceId });
  if (!created.ok || !created.chatId) throw new Error(created.error || 'chat');
  return { origin, chatId: created.chatId };
}

export function initMobileShare(bridge, win = window) {
  const flow = createMobileShareFlow({
    bridge, origin: win.location.origin,
    choose: async (payload, cancel) => {
      if (payload.workspaceId) return createProjectChat(payload.workspaceId, win.location.origin, win);
      const { getChats } = await import('./api/index.js');
      const list = await getChats();
      return chooseMobileShare(payload, list.chats || [], win.location.origin, cancel);
    },
    deliver: async ({ chatId, text, files, validate }) => {
      const { openChatFromNotification } = await import('../features/chat/services/chatSelection.js');
      await validate();
      openChatFromNotification({ chatId });
      // Chat selection may hydrate an unmounted pane; retain the exact id throughout.
      for (let tries = 0; tries < 100; tries++) {
        await validate();
        const apply = mobileComposer(chatId);
        if (apply) { await apply({ text, files, validate }); return; }
        await new Promise((resolve) => win.setTimeout(resolve, 50));
      }
      throw new Error('chat unavailable');
    },
    onError: () => win.alert(t('mobile.shareError')),
  });
  const receive = () => { void flow.receive(); };
  const visible = () => { if (win.document.visibilityState === 'visible') receive(); };
  win.addEventListener('cretli-mobile-share', receive);
  win.addEventListener('online', receive);
  win.document.addEventListener('visibilitychange', visible);
  receive();
  return () => {
    flow.dispose(); win.removeEventListener('cretli-mobile-share', receive); win.removeEventListener('online', receive);
    win.document.removeEventListener('visibilitychange', visible);
  };
}
