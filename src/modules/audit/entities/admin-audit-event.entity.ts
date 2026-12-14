import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type AuditOutcome = 'success' | 'failure';

/**
 * One administrative action, append-only and hash-chained: `hash` covers the
 * event and `prevHash`, the hash of the event before it, so deleting or
 * editing a row breaks every hash after it. See audit-chain.ts.
 */
@Entity('admin_audit_events')
@Index('IDX_admin_audit_occurred', ['occurredAt'])
@Index('IDX_admin_audit_actor_occurred', ['actor', 'occurredAt'])
export class AdminAuditEvent {
  /** Position in the chain; bigint, so TypeORM hands it out as a string. */
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  seq!: string;

  @Column({ type: 'timestamptz' })
  occurredAt!: Date;

  /** JWT subject of the admin. */
  @Column({ type: 'varchar', length: 128 })
  actor!: string;

  /** Controller.handler, e.g. PauseController.pause. */
  @Column({ type: 'varchar', length: 128 })
  action!: string;

  @Column({ type: 'varchar', length: 8 })
  method!: string;

  @Column({ type: 'varchar', length: 512 })
  path!: string;

  @Column({ type: 'varchar', length: 16 })
  outcome!: AuditOutcome;

  @Column({ type: 'int' })
  statusCode!: number;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip!: string | null;

  /** Route params, query and body of the request, secrets redacted. */
  @Column({ type: 'jsonb', default: () => "'{}'" })
  details!: Record<string, unknown>;

  @Column({ type: 'char', length: 64 })
  prevHash!: string;

  @Column({ type: 'char', length: 64 })
  hash!: string;
}
