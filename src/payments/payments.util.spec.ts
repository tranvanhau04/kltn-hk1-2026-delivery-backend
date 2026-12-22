import * as crypto from 'crypto';
import {
  buildPayoutTransferContent,
  buildVietQrUrl,
  parsePayoutCodeFromContent,
  verifyWebhookSecret,
} from './payments.util';

describe('payments.util (Phase 4 SePay + VietQR)', () => {
  it('builds and parses payout transfer content reliably', () => {
    const memo = buildPayoutTransferContent('PO-20261222-001');
    expect(memo).toBe('SEPAYOUT PO20261222001');
    expect(parsePayoutCodeFromContent(`Chuyen tien ${memo} thanh toan COD`)).toBe('PO20261222001');
    expect(parsePayoutCodeFromContent('NOI DUNG KHONG KHOP')).toBeNull();
  });

  it('generates valid VietQR compact2 image URL', () => {
    const url = buildVietQrUrl({
      bankName: 'MBBank',
      bankAccountNo: '0901234567',
      bankAccountHolder: 'SHOP ABC',
      amount: 550000,
      transferContent: 'SEPAYOUT PO20261222001',
    });
    expect(url).toContain('https://img.vietqr.io/image/MB-0901234567-compact2.png');
    expect(url).toContain('amount=550000');
    expect(url).toContain('addInfo=SEPAYOUT%20PO20261222001');
  });

  it('verifies Apikey header and HMAC-SHA256 signature in constant time', () => {
    const secret = 'super-secret-webhook-key';
    const raw = JSON.stringify({ id: 999, transferAmount: 500000 });
    const sig = crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');

    expect(
      verifyWebhookSecret({
        secret,
        authorizationHeader: `Apikey ${secret}`,
        rawBodyString: raw,
      }),
    ).toBe(true);

    expect(
      verifyWebhookSecret({
        secret,
        signatureHeader: sig,
        rawBodyString: raw,
      }),
    ).toBe(true);

    expect(
      verifyWebhookSecret({
        secret,
        authorizationHeader: 'Apikey wrong-key',
        rawBodyString: raw,
      }),
    ).toBe(false);

    expect(
      verifyWebhookSecret({
        secret,
        signatureHeader: 'bad-signature',
        rawBodyString: raw,
      }),
    ).toBe(false);

    expect(
      verifyWebhookSecret({
        secret: undefined,
        authorizationHeader: `Apikey ${secret}`,
        rawBodyString: raw,
      }),
    ).toBe(false);
  });
});
