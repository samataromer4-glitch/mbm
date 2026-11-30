import crypto from 'node:crypto';

export interface ZaadConfig {
  mode: 'live' | 'sandbox';
  merchantId: string;
  apiBaseUrl: string | null;
  callbackSecret: string;
}

// Ephemeral in-memory fallback secret for sandbox mode when live merchant credentials aren't configured.
const SANDBOX_EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

export function getZaadConfig(): ZaadConfig {
  const merchantId = process.env.ZAAD_MERCHANT_ID?.trim();
  const apiBaseUrl = process.env.ZAAD_API_BASE_URL?.trim();
  const apiSecret = process.env.ZAAD_API_SECRET?.trim();
  const callbackSecret = process.env.ZAAD_CALLBACK_SECRET?.trim();

  if (merchantId && apiBaseUrl && apiSecret && callbackSecret) {
    return {
      mode: 'live',
      merchantId,
      apiBaseUrl,
      callbackSecret,
    };
  }

  return {
    mode: 'sandbox',
    merchantId: 'SANDBOX-ZAAD-MERCHANT',
    apiBaseUrl: null,
    callbackSecret: SANDBOX_EPHEMERAL_SECRET,
  };
}

export function signZaadPayload(payloadJson: string): string {
  const cfg = getZaadConfig();
  return crypto.createHmac('sha256', cfg.callbackSecret).update(payloadJson).digest('hex');
}

export function verifyZaadSignature(payloadJson: string, signatureHex: string | undefined): boolean {
  if (!signatureHex) return false;
  const expectedHex = signZaadPayload(payloadJson);
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(signatureHex.trim(), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
