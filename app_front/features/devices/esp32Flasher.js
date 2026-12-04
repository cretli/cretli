import { ESPLoader, Transport } from 'esptool-js';
import { resetEsp32Application } from './esp32UsbProtocol.js';

export async function flashStarter(port, release, progress, onTransport, { Loader = ESPLoader, SerialTransport = Transport, reset = resetEsp32Application } = {}) {
  const transport = new SerialTransport(port, false);
  onTransport(transport);
  const loader = new Loader({ transport, baudrate: 115200, romBaudrate: 115200, terminal: { clean() {}, write() {}, writeLine() {} } });
  let written = false;
  let failure;
  try {
    await loader.main();
    const flashId = await loader.readFlashId();
    if ((flashId >>> 16) < 22) throw new Error('four-megabyte-flash-required');
    if (loader.chip.CHIP_NAME !== 'ESP32') throw new Error('original-esp32-required');
    await loader.writeFlash({ fileArray: release.parts, flashSize: '4MB', flashMode: 'dio', flashFreq: '40m', eraseAll: false, compress: true,
      reportProgress: (index, written, total) => progress(Math.round((index + written / total) * 100 / release.parts.length)) });
    // esptool-js 0.7.1 HardReset only deasserts RTS; explicitly pulse EN to leave its RAM flasher.
    written = true;
    try { await reset(port); } catch { /* A written image can still be configured after manual reset/reconnect. */ }
  } catch (error) { failure = error; }
  try { await transport.disconnect(); } catch (error) { if (!written && !failure) failure = error; }
  finally { onTransport(null); }
  if (failure) throw failure;
}
