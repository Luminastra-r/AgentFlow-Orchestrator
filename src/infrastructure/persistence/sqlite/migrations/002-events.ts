const jobColumns = `
 status TEXT GENERATED ALWAYS AS (json_extract(data,'$.status')) STORED NOT NULL CHECK(status IN ('PENDING','LEASED','RETRY','SUCCEEDED','DEAD_LETTER','CANCELLED')),
 available_at TEXT GENERATED ALWAYS AS (json_extract(data,'$.availableAt')) STORED NOT NULL,
 lease_owner TEXT GENERATED ALWAYS AS (json_extract(data,'$.leaseOwner')) STORED,
 lease_token INTEGER GENERATED ALWAYS AS (json_extract(data,'$.leaseToken')) STORED NOT NULL CHECK(lease_token>=0),
 lease_expires_at TEXT GENERATED ALWAYS AS (json_extract(data,'$.leaseExpiresAt')) STORED,
 CHECK(json_extract(data,'$.id') IS id),
 CHECK(status <> 'LEASED' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))`;
export const eventSql = `
CREATE TABLE event_consumers(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE event_deliveries(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 event_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.eventId')) STORED NOT NULL REFERENCES events(id),
 consumer_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.consumerId')) STORED NOT NULL REFERENCES event_consumers(id),
 aggregate_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.aggregateId')) STORED NOT NULL,
 aggregate_sequence INTEGER GENERATED ALWAYS AS (json_extract(data,'$.aggregateSequence')) STORED NOT NULL,
 ${jobColumns}, UNIQUE(event_id,consumer_id)) STRICT;
CREATE INDEX delivery_claim ON event_deliveries(status,available_at);
CREATE INDEX delivery_order ON event_deliveries(consumer_id,event_id,status);
CREATE INDEX delivery_blockers ON event_deliveries(consumer_id,aggregate_id,aggregate_sequence) WHERE status<>'SUCCEEDED';
CREATE TABLE consumer_inbox(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 event_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.eventId')) STORED NOT NULL REFERENCES events(id),
 consumer_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.consumerId')) STORED NOT NULL REFERENCES event_consumers(id),
 UNIQUE(event_id,consumer_id), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE external_inbox(producer TEXT NOT NULL, message_id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
 event_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.eventId')) STORED NOT NULL UNIQUE REFERENCES events(id),
 PRIMARY KEY(producer,message_id)) STRICT;
CREATE TABLE timers(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 dedupe_key TEXT GENERATED ALWAYS AS (json_extract(data,'$.spec.dedupeKey')) STORED NOT NULL UNIQUE,
 fired_event_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.firedEventId')) STORED UNIQUE REFERENCES events(id),
 ${jobColumns}, CHECK(status<>'SUCCEEDED' OR fired_event_id IS NOT NULL)) STRICT;
CREATE INDEX timer_due ON timers(status,available_at);
CREATE TABLE engine_attempts(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 kind TEXT GENERATED ALWAYS AS (json_extract(data,'$.kind')) STORED NOT NULL CHECK(kind IN ('delivery','timer')),
 job_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.jobId')) STORED NOT NULL,
 token INTEGER GENERATED ALWAYS AS (json_extract(data,'$.token')) STORED NOT NULL,
 UNIQUE(kind,job_id,token), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE engine_replays(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE event_workers(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TRIGGER delivery_fence BEFORE UPDATE ON event_deliveries WHEN NEW.lease_token<OLD.lease_token
 BEGIN SELECT RAISE(ABORT,'Fencing token regression'); END;
CREATE TRIGGER delivery_event_identity BEFORE INSERT ON event_deliveries
 WHEN NOT EXISTS (SELECT 1 FROM events WHERE id=NEW.event_id AND aggregate_id=NEW.aggregate_id AND aggregate_sequence=NEW.aggregate_sequence)
 BEGIN SELECT RAISE(ABORT,'Delivery event identity mismatch'); END;
CREATE TRIGGER delivery_identity_update BEFORE UPDATE ON event_deliveries
 WHEN NEW.event_id<>OLD.event_id OR NEW.consumer_id<>OLD.consumer_id OR NEW.aggregate_id<>OLD.aggregate_id OR NEW.aggregate_sequence<>OLD.aggregate_sequence
 BEGIN SELECT RAISE(ABORT,'Delivery identity is immutable'); END;
CREATE TRIGGER timer_fence BEFORE UPDATE ON timers WHEN NEW.lease_token<OLD.lease_token
 BEGIN SELECT RAISE(ABORT,'Fencing token regression'); END;
${['consumer_inbox', 'external_inbox', 'engine_replays'].map(table => `
CREATE TRIGGER ${table}_immutable_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
CREATE TRIGGER ${table}_immutable_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;`).join('\n')}
`;
