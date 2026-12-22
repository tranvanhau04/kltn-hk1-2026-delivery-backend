import * as crypto from 'crypto';

/** Standard VietQR bank BIN/short code mapping for common Vietnamese banks. */
const VIETQR_BANK_CODES: Record<string, string> = {
  VCB: 'VCB',
  VIETCOMBANK: 'VCB',
  TCB: 'TCB',
  TECHCOMBANK: 'TCB',
  MB: 'MB',
  MBBANK: 'MB',
  ACB: 'ACB',
  BIDV: 'BIDV',
  VTB: 'ICB',
  VIETINBANK: 'ICB',
  VPB: 'VPB',
  VPBANK: 'VPB',
  TPB: 'TPB',
  TPBANK: 'TPB',
  STB: 'STB',
  SACOMBANK: 'STB',
  AGRIBANK: 'VBA',
  SHB: 'SHB',
  HDBANK: 'HDB',
  VIB: 'VIB',
  OCB: 'OCB',
};

export function normalizeVietQrBankCode(bankName?: string | null): string {
  if (!bankName) return 'MB';
  const cleaned = bankName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  for (const [key, code] of Object.entries(VIETQR_BANK_CODES)) {
    if (cleaned.includes(key)) return code;
  }
  return cleaned.slice(0, 10) || 'MB';
}

/** Generates deterministic transfer memo parsed by SePay webhook reconciliation. */
export function buildPayoutTransferContent(payoutCode: string): string {
  const sanitized = payoutCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return `SEPAYOUT ${sanitized}`;
}

/** Extracts payout code token from arbitrary bank transfer memo text. */
export function parsePayoutCodeFromContent(content: string): string | null {
  if (!content) return null;
  const upper = content.toUpperCase();
  const m = upper.match(/\bSEPAYOUT[\s_-]*([A-Z0-9]{4,40})\b/);
  return m ? m[1] : null;
}

/** Builds official VietQR QuickLink image URL (compact2 template). */
export function buildVietQrUrl(params: {
  bankName?: string | null;
  bankAccountNo?: string | null;
  bankAccountHolder?: string | null;
  amount: number;
  transferContent: string;
}): string | null {
  const accountNo = (params.bankAccountNo ?? '').replace(/\s+/g, '').trim();
  if (!accountNo || params.amount <= 0) return null;

  const bankCode = normalizeVietQrBankCode(params.bankName);
  const roundedAmount = Math.round(params.amount);
  const addInfo = encodeURIComponent(params.transferContent);
  const accountName = encodeURIComponent((params.bankAccountHolder ?? '').trim());
  return `https://img.vietqr.io/image/${bankCode}-${accountNo}-compact2.png?amount=${roundedAmount}&addInfo=${addInfo}&accountName=${accountName}`;
}

/**
 * Constant-time verification of SePay webhook authentication.
 * Supports either:
 * - `Authorization: Apikey <secret>` (SePay standard header), OR
 * - `x-sepay-signature: <hex hmac-sha256(rawBody, secret)>`.
 */
export function verifyWebhookSecret(params: {
  secret: string | undefined;
  authorizationHeader?: string;
  signatureHeader?: string;
  rawBodyString: string;
}): boolean {
  const secret = params.secret?.trim();
  if (!secret) return false;

  // 1. Authorization: Apikey <secret>
  if (params.authorizationHeader) {
    const match = params.authorizationHeader.match(/^(?:Apikey|Bearer)\s+(.+)$/i);
    if (match) {
      const provided = match[1].trim();
      return timingSafeEqualStrings(provided, secret);
    }
  }

  // 2. HMAC-SHA256 signature header
  if (params.signatureHeader) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(params.rawBodyString, 'utf8')
      .digest('hex');
    const provided = params.signatureHeader
      .trim()
      .toLowerCase()
      .replace(/^sha256=/, '');
    return timingSafeEqualStrings(provided, expected);
  }

  return false;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
