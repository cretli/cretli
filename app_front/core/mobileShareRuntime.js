import { createMobileShareFlow, mobileComposer } from './mobileShare.js';
import { chooseMobileShare } from './mobileShareDialog.js';
import { t } from '../i18n/index.js';

export function initMobileShare(bridge, win = window) {
  const flow = createMobileShareFlow({
    bridge, origin: win.location.origin,
    choose: async (payload, cancel) => {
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
