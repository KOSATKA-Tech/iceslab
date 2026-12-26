-- IP-first: the static public IPv4 address clients dial for this node's
-- ingresses. NULL keeps the legacy hostname resolution in subscriptions;
-- TLS/SNI and HTTP Host remain domain-based and are not replaced by this.
ALTER TABLE "nodes" ADD COLUMN "public_ip" VARCHAR(45);
