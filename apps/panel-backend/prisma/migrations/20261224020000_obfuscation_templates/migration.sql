CREATE TABLE "obfuscation_templates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(64) NOT NULL,
    "description" VARCHAR(500),
    "transport" VARCHAR(16) NOT NULL,
    "method" VARCHAR(64) NOT NULL,
    "config" JSONB NOT NULL,
    "client_min_version" VARCHAR(32),
    "server_sync" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "obfuscation_templates_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "obfuscation_templates_name_key" ON "obfuscation_templates"("name");
ALTER TABLE "hosts" ADD COLUMN "obfuscation_template_id" UUID;
CREATE INDEX "hosts_obfuscation_template_id_idx" ON "hosts"("obfuscation_template_id");
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_obfuscation_template_id_fkey" FOREIGN KEY ("obfuscation_template_id") REFERENCES "obfuscation_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Managed template catalog. Parameters come from the working KOSATKA AWG 3.1 R
-- config: I1/I2 are non-empty; I3-I5 are empty in production and therefore not
-- emitted. No secrets are stored here (Salamander password comes from profile).
INSERT INTO "obfuscation_templates" ("name", "description", "transport", "method", "config", "client_min_version", "server_sync") VALUES
('standard', 'No extra UDP obfuscation', 'udp', 'none', '{"xrayJson":{"layers":[]}}'::jsonb, NULL, false),
('salamander', 'Hysteria2 Salamander obfuscation (native server)', 'udp', 'salamander', '{"xrayJson":{"layers":[{"type":"salamander"}]}}'::jsonb, 'xray>=26.10', false),
('r-hy2-finalmask', 'HY2 R: Salamander + Xray FinalMask UDP Noise equivalent of AWG 3.1 R CPS I1-I2; server remains native Hysteria2 Salamander', 'udp', 'finalmask-noise-r', '{"xrayJson":{"layers":[{"type":"salamander"},{"type":"noise","settings":{"reset":"30-60","noise":[{"type":"exp","packet":"<b 0x01><r 4><t><b 0x00ffff00fefefefefdfdfdfd12345678><r 8>","delay":"5-15"},{"type":"exp","packet":"<b 0x05><b 0x00ffff00fefefefefdfdfdfd12345678><b 0x0b><r 24>","delay":"5-15"}]}}]}}'::jsonb, 'xray>=26.10', false);
