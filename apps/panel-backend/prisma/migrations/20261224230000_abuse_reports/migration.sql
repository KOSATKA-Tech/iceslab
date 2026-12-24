-- Abuse intake, investigation, decisions and appeals (KOSATKA legal compliance).
-- Minimal schema: no traffic content, no message bodies; only the complaint text
-- supplied by the reporter, contact if given, target references and decision log.

CREATE TABLE "abuse_reports" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "ref" VARCHAR(24) NOT NULL,
    "category" VARCHAR(32) NOT NULL,
    "severity" VARCHAR(16) NOT NULL DEFAULT 'normal',
    "status" VARCHAR(24) NOT NULL DEFAULT 'new',
    "target_type" VARCHAR(32) NOT NULL,
    "target_display" VARCHAR(255),
    "target_hash" CHAR(64),
    "target_user_id" UUID,
    "target_telegram_id" BIGINT,
    "reporter_contact" VARCHAR(255),
    "summary" TEXT NOT NULL,
    "evidence_text" TEXT,
    "evidence_json" JSONB,
    "evidence_frozen_at" TIMESTAMPTZ(6),
    "restriction" VARCHAR(32) NOT NULL DEFAULT 'none',
    "restriction_meta" JSONB,
    "restricted_at" TIMESTAMPTZ(6),
    "lifted_at" TIMESTAMPTZ(6),
    "appeal_text" TEXT,
    "appealed_at" TIMESTAMPTZ(6),
    "resolution" TEXT,
    "access_token_hash" CHAR(64) NOT NULL,
    "closed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "abuse_reports_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "abuse_events" (
    "id" BIGSERIAL NOT NULL,
    "report_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_kind" VARCHAR(32) NOT NULL,
    "actor_label" VARCHAR(128) NOT NULL,
    "action" VARCHAR(48) NOT NULL,
    "from_status" VARCHAR(24),
    "to_status" VARCHAR(24),
    "note" TEXT,
    "metadata" JSONB,
    CONSTRAINT "abuse_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "abuse_reports_ref_key" ON "abuse_reports"("ref");
CREATE INDEX "abuse_reports_status_created_at_idx" ON "abuse_reports"("status", "created_at" DESC);
CREATE INDEX "abuse_reports_category_idx" ON "abuse_reports"("category");
CREATE INDEX "abuse_reports_target_user_id_idx" ON "abuse_reports"("target_user_id");
CREATE INDEX "abuse_reports_target_hash_idx" ON "abuse_reports"("target_hash");
CREATE INDEX "abuse_events_report_id_at_idx" ON "abuse_events"("report_id", "at");

ALTER TABLE "abuse_reports" ADD CONSTRAINT "abuse_reports_target_user_id_fkey"
    FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "abuse_events" ADD CONSTRAINT "abuse_events_report_id_fkey"
    FOREIGN KEY ("report_id") REFERENCES "abuse_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
