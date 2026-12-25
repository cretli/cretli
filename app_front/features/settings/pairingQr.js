import qrcode from 'qrcode-generator';

// Never send a pairing credential to an external image service.
export function pairingQr(code) {
  const qr = qrcode(0, 'M');
  qr.addData('CRETLI:CHROME:1:' + code, 'Alphanumeric');
  qr.make();
  return qr.createDataURL(6, 24);
}
