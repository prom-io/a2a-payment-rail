import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Append-only, hash-chained log of administrative actions
 * (src/modules/audit). `seq` orders the chain; nothing updates or deletes rows.
 */
export class AddAdminAuditEvents1797248280000 implements MigrationInterface {
  name = 'AddAdminAuditEvents1797248280000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "admin_audit_events" (
        "seq" BIGSERIAL NOT NULL,
        "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "actor" character varying(128) NOT NULL,
        "action" character varying(128) NOT NULL,
        "method" character varying(8) NOT NULL,
        "path" character varying(512) NOT NULL,
        "outcome" character varying(16) NOT NULL,
        "statusCode" integer NOT NULL,
        "ip" character varying(64),
        "details" jsonb NOT NULL DEFAULT '{}',
        "prevHash" character(64) NOT NULL,
        "hash" character(64) NOT NULL,
        CONSTRAINT "PK_7956d9e0bd9d34563c2e672539a" PRIMARY KEY ("seq")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_admin_audit_actor_occurred" ON "admin_audit_events" ("actor", "occurredAt")
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_admin_audit_occurred" ON "admin_audit_events" ("occurredAt")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX "public"."IDX_admin_audit_occurred"
    `);
    await queryRunner.query(`
      DROP INDEX "public"."IDX_admin_audit_actor_occurred"
    `);
    await queryRunner.query(`
      DROP TABLE "admin_audit_events"
    `);
  }
}
