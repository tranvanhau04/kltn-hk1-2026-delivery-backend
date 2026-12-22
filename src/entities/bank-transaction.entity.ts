import { Entity, Column, PrimaryColumn, Index } from 'typeorm';

export enum BankTransactionProvider {
  SEPAY = 'SEPAY',
  MOCK = 'MOCK',
}

export enum BankTransactionDirection {
  IN = 'IN',
  OUT = 'OUT',
}

export enum BankTransactionStatus {
  RECEIVED = 'RECEIVED',
  MATCHED = 'MATCHED',
  UNMATCHED = 'UNMATCHED',
  AMOUNT_MISMATCH = 'AMOUNT_MISMATCH',
  DUPLICATE = 'DUPLICATE',
  FAILED = 'FAILED',
}

@Entity('bank_transactions')
@Index('idx_bank_tx_status_created', ['status', 'createdAt'])
@Index('idx_bank_tx_matched', ['matchedType', 'matchedId'])
export class BankTransaction {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'provider', type: 'varchar', length: 20, default: BankTransactionProvider.SEPAY })
  provider: BankTransactionProvider;

  /** Unique provider transaction ID enforcing webhook idempotency. */
  @Index('uq_bank_tx_external_id', { unique: true })
  @Column({ name: 'external_tx_id', type: 'varchar', length: 120, unique: true })
  externalTxId: string;

  @Column({ name: 'direction', type: 'varchar', length: 10 })
  direction: BankTransactionDirection;

  @Column({ name: 'amount', type: 'decimal', precision: 14, scale: 2 })
  amount: number;

  @Column({ name: 'transfer_content', type: 'varchar', length: 500 })
  transferContent: string;

  @Column({ name: 'account_no', type: 'varchar', length: 64, nullable: true })
  accountNo: string | null;

  @Column({ name: 'gateway', type: 'varchar', length: 64, nullable: true })
  gateway: string | null;

  @Column({ name: 'transaction_at', type: 'timestamp', nullable: true })
  transactionAt: Date | null;

  @Column({ name: 'raw_payload', type: 'json' })
  rawPayload: Record<string, unknown>;

  @Column({ name: 'matched_type', type: 'varchar', length: 32, nullable: true })
  matchedType: 'COD_PAYOUT' | 'SHOP_DEBT' | null;

  @Column({ name: 'matched_id', type: 'varchar', length: 36, nullable: true })
  matchedId: string | null;

  @Column({ name: 'status', type: 'varchar', length: 32, default: BankTransactionStatus.RECEIVED })
  status: BankTransactionStatus;

  @Column({ name: 'error_note', type: 'text', nullable: true })
  errorNote: string | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
