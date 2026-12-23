-- INCY fetches a full Xray JSON array and imports every array element as one
-- profile. The KOSATKA subscription puts the client-side Auto · Optimal full
-- config first in that array, followed by the manual profiles (including the
-- AmneziaWG container), so INCY gets Auto as its own leading profile.
--
-- Idempotent and non-clobbering: an operator's own rule with this name stays.
INSERT INTO "subscription_response_rules" ("id", "name", "ua_pattern", "format", "priority", "updated_at") VALUES
  (gen_random_uuid(), 'INCY', '(?i)^INCY/', 'xrayjson-array', 235, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;
