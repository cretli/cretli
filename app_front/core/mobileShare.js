/** Each operation revalidates native origin/session ownership. No payload is persisted in the UI. */
export function createMobileShareFlow({ bridge, origin, choose, deliver, onError = (_error) => {}, decode = atob, makeFile = (parts, name, options) => new File(parts, name, options) }) {
  let running = false, stopped = false;
  let dismiss = () => {};
  return {
    async receive() {
      if (running || stopped) return;
      running = true;
      let payload;
      try {
        await bridge.activate();
        payload = await bridge.sharePending();
        if (!payload.token || stopped) return;
        if (payload.origin !== origin) throw new Error('origin');
        const target = await choose(payload, (cancel) => { dismiss = cancel; if (stopped) cancel(); });
        if (!target || stopped) { await bridge.shareCancel(payload.token); return; }
        if (target.origin !== origin || !/^[a-zA-Z0-9_-]{1,128}$/.test(target.chatId)) throw new Error('target');
        const args = { token: payload.token, chatId: target.chatId };
        if (!(await bridge.shareConfirm(args)).confirmed) throw new Error('expired');
        const validate = async () => {
          if (stopped || !(await bridge.shareValidate(args)).confirmed) throw new Error('expired');
        };
        const files = [];
        if (!Array.isArray(payload.files) || payload.files.length > 10 || (payload.text || '').length > 65536) throw new Error('size');
        let total = 0;
        for (const [index, file] of payload.files.entries()) {
          total += file.size;
          if (!Number.isSafeInteger(file.size) || file.size < 0 || total > 16 * 1024 * 1024) throw new Error('size');
          const parts = [];
          for (let offset = 0; offset < file.size;) {
            await validate();
            const chunk = await bridge.shareRead({ ...args, index, offset });
            const binary = decode(chunk.base64);
            if (!binary.length || binary.length > 49152 || offset + binary.length > file.size) throw new Error('chunk');
            parts.push(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
            offset += binary.length;
          }
          files.push(makeFile(parts, file.name, { type: file.type }));
        }
        await validate();
        await deliver({ chatId: target.chatId, text: payload.text || '', files, validate });
        await bridge.shareComplete(payload.token);
      } catch (error) {
        // Resume and reconnect also probe the bridge when nothing was shared.
        if (!payload?.token) return;
        try { await bridge.shareCancel(payload.token); } catch { /* Native navigation already discarded it. */ }
        if (!stopped) onError(error);
      } finally { running = false; dismiss = () => {}; }
    },
    dispose() { stopped = true; dismiss(); },
  };
}

const composers = new Map();
/** Registration belongs to a concrete mounted chat, never to the currently active tab. */
export function registerMobileComposer(chatId, root, apply) {
  if (!chatId) return () => {};
  const entry = { root, apply };
  composers.set(chatId, entry);
  return () => { if (composers.get(chatId) === entry) composers.delete(chatId); };
}
export function mobileComposer(chatId) {
  const entry = composers.get(chatId);
  return entry?.root.isConnected ? entry.apply : null;
}

/** Upload into one concrete draft, committing attachments only after the final session check. */
export function createMobileDraftReceiver({ isAvailable, upload, attach, appendText, focus }) {
  return async ({ text, files, validate }) => {
    const ready = [];
    for (const file of files) {
      await validate();
      if (!isAvailable()) throw new Error('Chat unavailable');
      const result = await upload(file);
      if (!result.ok || !result.path) throw new Error(result.error || 'Upload failed');
      ready.push({ file, path: result.path });
    }
    await validate();
    if (!isAvailable()) throw new Error('Chat unavailable');
    for (const item of ready) attach(item);
    appendText(text);
    focus();
  };
}
