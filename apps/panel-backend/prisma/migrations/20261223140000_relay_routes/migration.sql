CREATE TABLE "relay_routes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(64) NOT NULL,
    "entry_node_id" UUID NOT NULL,
    "target_node_id" UUID NOT NULL,
    "transport" VARCHAR(8) NOT NULL,
    "listen_port" INTEGER NOT NULL,
    "target_host" VARCHAR(253),
    "target_port" INTEGER NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "advertise_direct" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "relay_routes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "relay_routes_transport_check" CHECK ("transport" IN ('tcp', 'udp')),
    CONSTRAINT "relay_routes_ports_check" CHECK ("listen_port" BETWEEN 1 AND 65535 AND "target_port" BETWEEN 1 AND 65535),
    CONSTRAINT "relay_routes_self_check" CHECK ("entry_node_id" <> "target_node_id")
);
CREATE UNIQUE INDEX "relay_routes_entry_node_id_transport_listen_port_key" ON "relay_routes"("entry_node_id", "transport", "listen_port");
CREATE INDEX "relay_routes_target_node_id_transport_target_port_enabled_idx" ON "relay_routes"("target_node_id", "transport", "target_port", "enabled");
ALTER TABLE "relay_routes" ADD CONSTRAINT "relay_routes_entry_node_id_fkey" FOREIGN KEY ("entry_node_id") REFERENCES "nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "relay_routes" ADD CONSTRAINT "relay_routes_target_node_id_fkey" FOREIGN KEY ("target_node_id") REFERENCES "nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Data migration: lift existing manual host port overrides into declarative
-- relay routes. Entry node is resolved by the override host's first-created
-- active node (the canonical node for that public hostname); target is the
-- binding's node and its bound VPN port, so clients keep the exact same
-- entry:listenPort -> target:targetPort path without hard-coded scripts.
INSERT INTO "relay_routes" (
  "name", "entry_node_id", "target_node_id", "transport", "listen_port",
  "target_host", "target_port", "priority", "enabled", "advertise_direct"
)
SELECT DISTINCT ON (entry.id, b."transport", h."port_override")
  LEFT(h."remark", 64), entry.id, b."node_id", b."transport", h."port_override",
  NULL, b."port", h."priority", true, false
FROM "hosts" h
JOIN "profile_node_bindings" b ON b.id = h."binding_id"
JOIN LATERAL (
  SELECT en.id
  FROM "nodes" en
  WHERE en."deleted_at" IS NULL
    AND split_part(en."address", ':', 1) = split_part(h."address_override", ':', 1)
  ORDER BY en."created_at" ASC
  LIMIT 1
) entry ON true
WHERE h."enabled" IS TRUE
  AND h."address_override" IS NOT NULL
  AND h."port_override" IS NOT NULL
ORDER BY entry.id, b."transport", h."port_override", h."priority" ASC;

UPDATE "hosts" h
SET "address_override" = NULL, "port_override" = NULL, "updated_at" = now()
WHERE h."address_override" IS NOT NULL
  AND h."port_override" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "profile_node_bindings" b
    JOIN "relay_routes" r
      ON r."target_node_id" = b."node_id"
     AND r."transport" = b."transport"
     AND r."target_port" = b."port"
     AND r."listen_port" = h."port_override"
    WHERE b.id = h."binding_id"
  );
