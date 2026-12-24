-- Hitchlet recursive-domain baseline schema.
-- Single schema used to initialize a new empty SQLite ledger. The runtime
-- configures connection pragmas and applies this file in one immediate
-- transaction; a failed initialization rolls back completely.
-- A non-empty database with any other structure is rejected and left intact.

-- Tables

CREATE TABLE agent_commands (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  controller_epoch INTEGER NOT NULL CHECK (controller_epoch > 0),
  machine_epoch INTEGER NOT NULL CHECK (machine_epoch > 0),
  generation INTEGER CHECK (generation IS NULL OR generation > 0),
  control_version INTEGER CHECK (control_version IS NULL OR control_version > 0),
  lease_version INTEGER CHECK (lease_version IS NULL OR lease_version > 0),
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'acknowledged', 'completed', 'expired', 'cancelled', 'unknown')),
  not_after_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (agent_id, sequence),
  UNIQUE (id, agent_id),
  CHECK (not_after_ms > created_at_ms)
) STRICT;

CREATE TABLE agent_receipts (
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  agent_boot_id TEXT NOT NULL,
  receipt_sequence INTEGER NOT NULL CHECK (receipt_sequence >= 0),
  phase TEXT NOT NULL CHECK (phase IN ('accepted', 'running', 'succeeded', 'failed', 'rejected')),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  control_version INTEGER CHECK (control_version IS NULL OR control_version > 0),
  lease_version INTEGER CHECK (lease_version IS NULL OR lease_version > 0),
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
  received_at_ms INTEGER NOT NULL CHECK (received_at_ms >= 0),
  UNIQUE (command_id, receipt_sequence),
  FOREIGN KEY (command_id, agent_id) REFERENCES agent_commands(id, agent_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE RESTRICT,
  node_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('host', 'runtime')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  credential_hash TEXT NOT NULL,
  protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version > 0),
  current_boot_id TEXT,
  last_seen_at_ms INTEGER,
  accepted_controller_epoch INTEGER NOT NULL DEFAULT 0 CHECK (accepted_controller_epoch >= 0),
  host_identity TEXT,
  enrollment_hash TEXT,
  enrollment_expires_at_ms INTEGER,
  session_epoch INTEGER NOT NULL DEFAULT 0 CHECK (session_epoch >= 0),
  enrollment_consumed INTEGER NOT NULL DEFAULT 0 CHECK (enrollment_consumed IN (0, 1)),
  UNIQUE (id, machine_id),
  FOREIGN KEY (node_id, machine_id) REFERENCES nodes(id, machine_id) ON DELETE RESTRICT,
  CHECK ((kind = 'host' AND node_id IS NULL) OR (kind = 'runtime' AND node_id IS NOT NULL))
) STRICT;

CREATE TABLE allocations (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('tenant', 'infrastructure', 'validation')),
  ticket_id TEXT UNIQUE REFERENCES tickets(id) ON DELETE RESTRICT,
  image_validation_id TEXT UNIQUE REFERENCES image_validations(id) ON DELETE RESTRICT,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL,
  runtime_identity_id TEXT NOT NULL REFERENCES runtime_identities(id) ON DELETE RESTRICT,
  -- Reservation may wake an offline node before it can inspect source paths.
  -- Set exactly once after live verification, before the first tenant create.
  resolved_provision_contract_id TEXT REFERENCES resolved_provision_contracts(id) ON DELETE RESTRICT,
  image_artifact_id TEXT NOT NULL REFERENCES image_artifacts(id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK (generation > 0),
  -- New desired control intents increment this. Observations only increment
  -- entity version, and renewals additionally CAS leases.version.
  control_version INTEGER NOT NULL DEFAULT 1 CHECK (control_version > 0),
  desired_state TEXT NOT NULL CHECK (desired_state IN ('present', 'stopped', 'absent')),
  observed_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (observed_state IN ('unknown', 'absent', 'creating', 'running', 'stopped', 'error')),
  cleanup_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (cleanup_status IN ('pending', 'running', 'blocked', 'complete')),
  actual_resources_json TEXT CHECK (actual_resources_json IS NULL OR json_valid(actual_resources_json)),
  -- Infrastructure has no Ticket: its accepted resource contract is explicit.
  resource_contract_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(resource_contract_json)),
  manifest_id TEXT UNIQUE,
  manifest_revision INTEGER NOT NULL DEFAULT 0 CHECK (manifest_revision >= 0),
  manifest_complete INTEGER NOT NULL DEFAULT 0 CHECK (manifest_complete IN (0, 1)),
  ownership_json TEXT NOT NULL CHECK (json_valid(ownership_json)),
  access_secret_ref TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  UNIQUE (id, machine_id),
  UNIQUE (id, node_id),
  UNIQUE (id, generation),
  UNIQUE (id, ticket_id),
  UNIQUE (id, runtime_identity_id),
  FOREIGN KEY (node_id, machine_id) REFERENCES nodes(id, machine_id) ON DELETE RESTRICT,
  FOREIGN KEY (node_id, runtime_identity_id) REFERENCES nodes(id, runtime_identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (resolved_provision_contract_id, node_id)
    REFERENCES resolved_provision_contracts(id, node_id) ON DELETE RESTRICT,
  FOREIGN KEY (image_validation_id, image_artifact_id, node_id)
    REFERENCES image_validations(id, image_artifact_id, node_id) ON DELETE RESTRICT,
  CHECK ((purpose = 'tenant' AND ticket_id IS NOT NULL AND image_validation_id IS NULL)
      OR (purpose = 'infrastructure' AND ticket_id IS NULL AND image_validation_id IS NULL)
      OR (purpose = 'validation' AND ticket_id IS NULL AND image_validation_id IS NOT NULL)),
  CHECK (manifest_complete = 0 OR manifest_id IS NOT NULL),
  CHECK (cleanup_status <> 'complete' OR (desired_state = 'absent' AND observed_state = 'absent'))
) STRICT;

CREATE TABLE artifact_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  cache_origin TEXT,
  version INTEGER NOT NULL,
  credential_ref TEXT
) STRICT;

CREATE TABLE audit_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('consumer', 'agent', 'controller')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0),
  safe_details_json TEXT NOT NULL CHECK (json_valid(safe_details_json))
) STRICT;

CREATE TABLE capacity_claims (
  id TEXT PRIMARY KEY,
  allocation_id TEXT NOT NULL REFERENCES allocations(id) ON DELETE RESTRICT,
  pool_id TEXT NOT NULL REFERENCES capacity_pools(id) ON DELETE RESTRICT,
  component TEXT NOT NULL DEFAULT 'combined' CHECK (component IN ('combined', 'runtime', 'storage')),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'committed', 'quarantined', 'released')),
  cpu_millis INTEGER NOT NULL CHECK (cpu_millis >= 0),
  memory_mib INTEGER NOT NULL CHECK (memory_mib >= 0),
  scratch_mib INTEGER NOT NULL CHECK (scratch_mib >= 0),
  release_evidence_ref TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  released_at_ms INTEGER,
  CHECK (component <> 'runtime' OR scratch_mib = 0),
  CHECK (component <> 'storage' OR (cpu_millis = 0 AND memory_mib = 0)),
  CHECK ((state = 'released' AND released_at_ms IS NOT NULL)
      OR (state <> 'released' AND released_at_ms IS NULL))
) STRICT;

CREATE TABLE capacity_pools (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE RESTRICT,
  parent_allocation_id TEXT,
  total_cpu_millis INTEGER NOT NULL CHECK (total_cpu_millis >= 0),
  total_memory_mib INTEGER NOT NULL CHECK (total_memory_mib >= 0),
  total_scratch_mib INTEGER NOT NULL CHECK (total_scratch_mib >= 0),
  system_cpu_millis INTEGER NOT NULL DEFAULT 0 CHECK (system_cpu_millis >= 0),
  system_memory_mib INTEGER NOT NULL DEFAULT 0 CHECK (system_memory_mib >= 0),
  system_scratch_mib INTEGER NOT NULL DEFAULT 0 CHECK (system_scratch_mib >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  UNIQUE (id, machine_id),
  UNIQUE (parent_allocation_id),
  FOREIGN KEY (parent_allocation_id, machine_id)
    REFERENCES allocations(id, machine_id) ON DELETE RESTRICT,
  CHECK (system_cpu_millis <= total_cpu_millis),
  CHECK (system_memory_mib <= total_memory_mib),
  CHECK (system_scratch_mib <= total_scratch_mib)
) STRICT;

CREATE TABLE consumer_credentials (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  token_prefix TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms INTEGER CHECK (expires_at_ms IS NULL OR expires_at_ms > created_at_ms),
  revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= created_at_ms),
  last_used_at_ms INTEGER
) STRICT;

CREATE TABLE consumers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'human', 'service')),
  role TEXT NOT NULL DEFAULT 'consumer' CHECK (role IN ('viewer', 'consumer', 'operator', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  policy_id TEXT REFERENCES policies(id) ON DELETE RESTRICT,
  -- ConsumerAuthorization / ConsumerQuota. Application validates their full
  -- shape; creation must provide explicit authorization and effective limits.
  authorization_json TEXT NOT NULL CHECK (json_valid(authorization_json)),
  quota_json TEXT NOT NULL CHECK (json_valid(quota_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000)
    CHECK (updated_at_ms >= created_at_ms)
) STRICT;

CREATE TABLE engine_installations (
  runtime_identity_id TEXT NOT NULL REFERENCES runtime_identities(id) ON DELETE CASCADE,
  enrollment_id TEXT NOT NULL REFERENCES host_enrollments(id) ON DELETE CASCADE,
  installed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (runtime_identity_id, enrollment_id)
) STRICT;

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL CHECK (aggregate_version > 0),
  event_type TEXT NOT NULL,
  consumer_id TEXT REFERENCES consumers(id) ON DELETE RESTRICT,
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
) STRICT;

CREATE TABLE foundation_ticket_ledgers (
 id TEXT PRIMARY KEY NOT NULL,
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 snapshot_json TEXT NOT NULL CHECK(
   json_valid(snapshot_json)
   AND json_type(snapshot_json,'$.revision') IS 'integer'
   AND json_extract(snapshot_json,'$.revision')=revision
   AND json_type(snapshot_json,'$.tickets') IS 'array'
   AND json_type(snapshot_json,'$.commands') IS 'array'
   AND json_array_length(snapshot_json,'$.commands')=revision
 )
) STRICT;

CREATE TABLE gui_sessions (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  csrf_token_hash TEXT NOT NULL CHECK (length(csrf_token_hash) = 64),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
  revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= created_at_ms),
  last_seen_at_ms INTEGER CHECK (last_seen_at_ms IS NULL OR last_seen_at_ms >= created_at_ms),
  source_credential_id TEXT REFERENCES consumer_credentials(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE hitchlet_ticket_relations (
  ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  root_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  parent_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  issuer_consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  authority_until_ms INTEGER NOT NULL CHECK(authority_until_ms > 0),
  request_key TEXT NOT NULL CHECK(length(request_key) BETWEEN 1 AND 200),
  request_hash TEXT NOT NULL CHECK(length(request_hash) = 64),
  UNIQUE(parent_ticket_id,issuer_consumer_id,request_key),
  CHECK(ticket_id <> parent_ticket_id AND ticket_id <> root_ticket_id)
) STRICT;

CREATE TABLE holds (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('manual', 'maintenance', 'unmanaged_work', 'infrastructure', 'recovery')),
  reason TEXT NOT NULL,
  created_by_consumer_id TEXT REFERENCES consumers(id) ON DELETE RESTRICT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms INTEGER CHECK (expires_at_ms IS NULL OR expires_at_ms > created_at_ms),
  released_at_ms INTEGER
) STRICT;

CREATE TABLE host_enrollments (
  id TEXT PRIMARY KEY,
  host_identity TEXT UNIQUE,
  attachment_json TEXT CHECK (attachment_json IS NULL OR json_valid(attachment_json)),
  machine_id TEXT UNIQUE REFERENCES machines(id),
  snapshot_json TEXT CHECK (snapshot_json IS NULL OR json_valid(snapshot_json)),
  recovery_cpu_millis INTEGER CHECK (recovery_cpu_millis >= 0),
  recovery_memory_mib INTEGER CHECK (recovery_memory_mib >= 0),
  device_credential_hash TEXT,
  device_last_seen_at_ms INTEGER,
  device_boot_id TEXT,
  device_boot_seen_at_ms INTEGER,
  device_presence TEXT NOT NULL DEFAULT 'unknown'
    CHECK (device_presence IN ('present', 'absent', 'unknown')),
  device_cut_at_ms INTEGER,
  device_cut_boot_id TEXT,
  device_live_seen_at_ms INTEGER GENERATED ALWAYS AS (
    CASE
      WHEN device_cut_at_ms IS NULL OR device_last_seen_at_ms > device_cut_at_ms
        THEN device_last_seen_at_ms
    END
  ) VIRTUAL
) STRICT;

CREATE TABLE host_retirements (
  machine_id TEXT PRIMARY KEY REFERENCES machines(id),
  enrollment_id TEXT NOT NULL UNIQUE REFERENCES host_enrollments(id),
  host_identity TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('normal','force')),
  public_keys_json TEXT NOT NULL CHECK (json_valid(public_keys_json)),
  secret_refs_json TEXT NOT NULL CHECK (json_valid(secret_refs_json)),
  requested_at_ms INTEGER NOT NULL,
  retired_at_ms INTEGER,
  credentials_removed_at_ms INTEGER
) STRICT;

CREATE TABLE hyperv_ubuntu_bases (
  allocation_id TEXT PRIMARY KEY REFERENCES allocations(id) ON DELETE RESTRICT,
  request_hash TEXT NOT NULL CHECK (length(request_hash)=64),
  requested_by TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  docker_node_id TEXT UNIQUE REFERENCES nodes(id) ON DELETE RESTRICT,
  docker_request_hash TEXT CHECK (length(docker_request_hash)=64),
  release_requested_at_ms INTEGER,
  CHECK ((docker_node_id IS NULL)=(docker_request_hash IS NULL))
) STRICT;

CREATE TABLE idempotency_keys (
  consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  route_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  ticket_id TEXT REFERENCES tickets(id) ON DELETE RESTRICT,
  operation_id TEXT REFERENCES operations(id) ON DELETE RESTRICT,
  renewal_id TEXT REFERENCES lease_renewals(id) ON DELETE RESTRICT,
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  safe_response_json TEXT CHECK (safe_response_json IS NULL OR json_valid(safe_response_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  retain_until_ms INTEGER NOT NULL CHECK (retain_until_ms > created_at_ms),
  PRIMARY KEY (consumer_id, route_scope, idempotency_key)
) STRICT;

CREATE TABLE image_aliases (
  image_id TEXT NOT NULL REFERENCES images(id) ON DELETE RESTRICT,
  alias TEXT NOT NULL,
  image_version_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (image_id, alias),
  FOREIGN KEY (image_version_id, image_id)
    REFERENCES image_versions(id, image_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE image_artifacts (
  id TEXT PRIMARY KEY,
  image_version_id TEXT NOT NULL REFERENCES image_versions(id) ON DELETE RESTRICT,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('docker', 'hyperv', 'tart')),
  environment_kind TEXT NOT NULL CHECK (environment_kind IN ('container', 'vm')),
  architecture TEXT NOT NULL CHECK (architecture IN ('amd64', 'arm64')),
  guest_os TEXT NOT NULL CHECK (guest_os IN ('linux', 'windows', 'macos')),
  variant TEXT NOT NULL DEFAULT 'default',
  artifact_ref TEXT NOT NULL,
  content_digest TEXT NOT NULL CHECK (length(content_digest) > 0),
  minimum_cpu_millis INTEGER NOT NULL CHECK (minimum_cpu_millis >= 0),
  minimum_memory_mib INTEGER NOT NULL CHECK (minimum_memory_mib >= 0),
  minimum_scratch_mib INTEGER NOT NULL CHECK (minimum_scratch_mib >= 0),
  requirements_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(requirements_json)),
  -- access_recipe_json.accessProtocols must match ImageArtifact.accessProtocols.
  access_recipe_json TEXT NOT NULL CHECK (json_valid(access_recipe_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (image_version_id, backend_kind, architecture, variant),
  CHECK ((backend_kind = 'docker' AND environment_kind = 'container' AND guest_os = 'linux')
      OR (backend_kind = 'hyperv' AND environment_kind = 'vm' AND guest_os IN ('linux', 'windows'))
      OR (backend_kind = 'tart' AND environment_kind = 'vm' AND guest_os IN ('linux', 'macos') AND architecture = 'arm64'))
) STRICT;

CREATE TABLE image_caches (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  image_artifact_id TEXT NOT NULL REFERENCES image_artifacts(id) ON DELETE RESTRICT,
  desired_state TEXT NOT NULL CHECK (desired_state IN ('present', 'absent')),
  observed_state TEXT NOT NULL CHECK (observed_state IN ('missing', 'pulling', 'ready', 'invalid', 'evicting', 'unknown')),
  local_ref TEXT,
  digest_verified_at_ms INTEGER,
  pinned_until_ms INTEGER,
  size_mib INTEGER CHECK (size_mib IS NULL OR size_mib >= 0),
  last_error_json TEXT CHECK (last_error_json IS NULL OR json_valid(last_error_json)),
  PRIMARY KEY (node_id, image_artifact_id)
) STRICT;

CREATE TABLE image_validations (
  id TEXT PRIMARY KEY,
  image_artifact_id TEXT NOT NULL REFERENCES image_artifacts(id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  requested_by_consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  accepted_contract_json TEXT NOT NULL CHECK (json_valid(accepted_contract_json)),
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'releasing', 'succeeded', 'failed', 'cancelled')),
  test_outcome TEXT NOT NULL DEFAULT 'pending' CHECK (test_outcome IN ('pending', 'passed', 'failed')),
  cleanup_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (cleanup_status IN ('pending', 'running', 'blocked', 'complete')),
  scope_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(scope_json)),
  checks_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(checks_json)),
  report_id TEXT,
  deadline_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  evidence_expires_at_ms INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  UNIQUE (id, image_artifact_id, node_id),
  CHECK (deadline_ms > created_at_ms),
  CHECK ((state IN ('succeeded', 'failed', 'cancelled') AND cleanup_status = 'complete' AND finished_at_ms IS NOT NULL)
      OR (state NOT IN ('succeeded', 'failed', 'cancelled') AND finished_at_ms IS NULL)),
  CHECK (state <> 'succeeded' OR (test_outcome = 'passed' AND report_id IS NOT NULL)),
  CHECK (evidence_expires_at_ms IS NULL OR (finished_at_ms IS NOT NULL AND evidence_expires_at_ms > finished_at_ms))
) STRICT;

CREATE TABLE image_versions (
  id TEXT PRIMARY KEY,
  image_id TEXT NOT NULL REFERENCES images(id) ON DELETE RESTRICT,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'validating', 'published', 'deprecated', 'blocked')),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  entity_version INTEGER NOT NULL DEFAULT 1 CHECK (entity_version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  published_at_ms INTEGER,
  UNIQUE (image_id, version),
  UNIQUE (id, image_id)
) STRICT;

CREATE TABLE images (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  owner_consumer_id TEXT REFERENCES consumers(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT;

CREATE TABLE installations (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  installation_id TEXT NOT NULL UNIQUE,
  controller_epoch INTEGER NOT NULL DEFAULT 1 CHECK (controller_epoch > 0),
  current_network_deny_revision_id TEXT REFERENCES platform_network_deny_revisions(id) ON DELETE RESTRICT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  controller_origin TEXT
) STRICT;

CREATE TABLE lease_profile_events (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  runtime_at_ms INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  exit_code INTEGER,
  nano_remainder INTEGER NOT NULL CHECK (nano_remainder BETWEEN -1 AND 999999),
  PRIMARY KEY (lease_id, runtime_at_ms, nano_remainder)
) STRICT;

CREATE TABLE lease_profile_retired_events (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  runtime_at_ms INTEGER NOT NULL,
  nano_remainder INTEGER NOT NULL CHECK (nano_remainder BETWEEN -1 AND 999999),
  PRIMARY KEY (lease_id, runtime_at_ms, nano_remainder)
) STRICT;

CREATE TABLE lease_profile_samples (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  stream_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  sample_json TEXT NOT NULL CHECK (json_valid(sample_json)),
  PRIMARY KEY (lease_id, stream_id, sequence)
) STRICT;

CREATE TABLE lease_profiles (
  lease_id TEXT PRIMARY KEY REFERENCES leases(id),
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  allocation_id TEXT NOT NULL REFERENCES allocations(id),
  generation INTEGER NOT NULL,
  container_id TEXT NOT NULL,
  connection_revision_id TEXT NOT NULL,
  runtime_identity_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  opened_at_ms INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 60),
  retention_days INTEGER NOT NULL CHECK (retention_days BETWEEN 1 AND 30),
  state TEXT NOT NULL CHECK (state IN ('off', 'starting', 'running', 'disconnected', 'stopping')),
  cursor_stream TEXT,
  cursor_sequence INTEGER,
  last_sample_at_ms INTEGER,
  cursor_clock_offset_ms INTEGER,
  restart_pending INTEGER NOT NULL DEFAULT 0 CHECK (restart_pending IN (0, 1)),
  disabled_at_ms INTEGER,
  events_read_through_ms INTEGER CHECK (events_read_through_ms IS NULL OR events_read_through_ms >= 0)
) STRICT;

CREATE TABLE lease_remote_services (
  lease_id TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN ('ssh', 'vnc')),
  allocation_id TEXT NOT NULL REFERENCES allocations(id),
  state TEXT NOT NULL CHECK (state IN ('opening', 'ready', 'closing', 'unavailable')),
  secret_ref TEXT NOT NULL,
  username TEXT,
  fingerprint TEXT,
  issue TEXT,
  desktop TEXT,
  PRIMARY KEY (lease_id, generation, protocol)
) STRICT;

CREATE TABLE lease_renewals (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL REFERENCES leases(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  expected_version INTEGER NOT NULL CHECK (expected_version > 0),
  proposed_version INTEGER NOT NULL CHECK (proposed_version = expected_version + 1),
  proposed_expires_at_ms INTEGER NOT NULL CHECK (proposed_expires_at_ms > 0),
  is_initial_claim INTEGER NOT NULL CHECK (is_initial_claim IN (0, 1)),
  decision_deadline_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'confirmed', 'rejected', 'cancelled')),
  confirmed_receipt_json TEXT CHECK (confirmed_receipt_json IS NULL OR json_valid(confirmed_receipt_json)),
  rejection_json TEXT CHECK (rejection_json IS NULL OR json_valid(rejection_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  CHECK (decision_deadline_ms > created_at_ms),
  CHECK ((state = 'confirmed' AND confirmed_receipt_json IS NOT NULL)
      OR (state <> 'confirmed' AND confirmed_receipt_json IS NULL)),
  CHECK ((state IN ('pending', 'confirmed') AND rejection_json IS NULL)
      OR (state IN ('rejected', 'cancelled') AND rejection_json IS NOT NULL
          AND json_type(rejection_json, '$.code') IS 'text'
          AND length(json_extract(rejection_json, '$.code')) > 0))
) STRICT;

CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE RESTRICT,
  allocation_id TEXT NOT NULL UNIQUE REFERENCES allocations(id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoking', 'revoked')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  starts_at_ms INTEGER,
  last_renewed_at_ms INTEGER,
  claim_by_ms INTEGER,
  claimed_at_ms INTEGER,
  expires_at_ms INTEGER,
  renew_until_ms INTEGER,
  revoked_at_ms INTEGER,
  FOREIGN KEY (allocation_id, generation) REFERENCES allocations(id, generation) ON DELETE RESTRICT,
  FOREIGN KEY (allocation_id, ticket_id) REFERENCES allocations(id, ticket_id) ON DELETE RESTRICT,
  CHECK (state <> 'active' OR (claim_by_ms IS NOT NULL AND expires_at_ms IS NOT NULL AND renew_until_ms IS NOT NULL)),
  CHECK (expires_at_ms IS NULL OR renew_until_ms IS NULL OR expires_at_ms <= renew_until_ms),
  CHECK ((state = 'revoked' AND revoked_at_ms IS NOT NULL)
      OR (state <> 'revoked' AND revoked_at_ms IS NULL))
) STRICT;

CREATE TABLE machine_plug_bindings (
  binding_id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL UNIQUE REFERENCES machines(id),
  peripheral_id TEXT NOT NULL UNIQUE REFERENCES smart_plugs(peripheral_id)
) STRICT;

CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'cloud')),
  usage_mode TEXT NOT NULL CHECK (usage_mode IN ('shared', 'dedicated')),
  host_os TEXT NOT NULL CHECK (host_os IN ('windows', 'macos', 'linux')),
  architecture TEXT NOT NULL CHECK (architecture IN ('amd64', 'arm64')),
  admission TEXT NOT NULL DEFAULT 'disabled' CHECK (admission IN ('enabled', 'draining', 'disabled')),
  desired_power TEXT NOT NULL DEFAULT 'unchanged' CHECK (desired_power IN ('unchanged', 'on', 'off', 'sleeping')),
  observed_power TEXT NOT NULL DEFAULT 'unknown' CHECK (observed_power IN ('on', 'off', 'sleeping', 'unknown')),
  power_lifecycle TEXT NOT NULL DEFAULT 'unknown' CHECK (power_lifecycle IN
    ('idle', 'draining', 'shutdown_requested', 'off_expected', 'off_confirmed', 'waking', 'unknown')),
  power_cycle_id TEXT,
  power_transition_id TEXT,
  shutdown_operation_id TEXT REFERENCES operations(id) ON DELETE RESTRICT,
  accepted_shutdown_receipt_id TEXT REFERENCES agent_receipts(id) ON DELETE RESTRICT,
  out_of_band_evidence_id TEXT,
  shutdown_accepted_at_ms INTEGER,
  wake_not_before_ms INTEGER,
  wake_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (wake_attempt_count >= 0),
  power_transition_deadline_ms INTEGER,
  machine_epoch INTEGER NOT NULL DEFAULT 1 CHECK (machine_epoch > 0),
  policy_id TEXT REFERENCES policies(id) ON DELETE RESTRICT,
  labels_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(labels_json)),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(capabilities_json)),
  management_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(management_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  energy_settings_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(energy_settings_json)),
  energy_idle_since_ms INTEGER,
  power_stop_reason TEXT CHECK (power_stop_reason IN ('manual', 'energy')),
  power_review_id TEXT REFERENCES operations(id),
  CHECK (power_lifecycle NOT IN ('shutdown_requested', 'off_expected', 'waking')
      OR (power_cycle_id IS NOT NULL AND power_transition_id IS NOT NULL
          AND power_transition_deadline_ms IS NOT NULL)),
  CHECK (power_lifecycle <> 'off_expected' OR (shutdown_accepted_at_ms IS NOT NULL AND wake_not_before_ms IS NOT NULL
      AND wake_not_before_ms >= shutdown_accepted_at_ms)),
  CHECK (power_lifecycle <> 'off_confirmed' OR observed_power = 'off')
) STRICT;

CREATE TABLE managed_resources (
  id TEXT PRIMARY KEY,
  allocation_id TEXT NOT NULL REFERENCES allocations(id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK (generation > 0),
  parent_resource_id TEXT REFERENCES managed_resources(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('container', 'vm', 'disk', 'volume', 'network', 'network_policy', 'secret', 'workspace', 'endpoint', 'other')),
  provider_id TEXT,
  ownership TEXT NOT NULL CHECK (ownership IN ('owned', 'reference')),
  ownership_json TEXT NOT NULL CHECK (json_valid(ownership_json)),
  cleanup_policy TEXT NOT NULL CHECK (cleanup_policy IN ('destroy', 'retain_until', 'keep')),
  retention_until_ms INTEGER,
  observed_state TEXT NOT NULL DEFAULT 'unknown' CHECK (observed_state IN ('planned', 'present', 'absent', 'unknown', 'error')),
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
  FOREIGN KEY (allocation_id, node_id) REFERENCES allocations(id, node_id) ON DELETE RESTRICT,
  FOREIGN KEY (allocation_id, generation) REFERENCES allocations(id, generation) ON DELETE RESTRICT,
  CHECK (ownership <> 'reference' OR cleanup_policy = 'keep'),
  CHECK (cleanup_policy <> 'retain_until' OR retention_until_ms IS NOT NULL),
  CHECK (parent_resource_id IS NULL OR parent_resource_id <> id)
) STRICT;

CREATE TABLE network_profile_revisions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES network_profiles(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  -- Structured baseline denials + explicit grants, interpreted by RuntimeAgent.
  policy_json TEXT NOT NULL CHECK (json_valid(policy_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (profile_id, revision),
  UNIQUE (id, profile_id)
) STRICT;

CREATE TABLE network_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  current_revision_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  FOREIGN KEY (current_revision_id, id)
    REFERENCES network_profile_revisions(id, profile_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('docker', 'hyperv', 'tart')),
  provider_connection_id TEXT NOT NULL,
  runtime_identity_id TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  admission TEXT NOT NULL DEFAULT 'disabled' CHECK (admission IN ('enabled', 'draining', 'disabled')),
  observed_health TEXT NOT NULL DEFAULT 'unknown' CHECK (observed_health IN ('healthy', 'degraded', 'unknown', 'lost')),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(capabilities_json)),
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  latest_observation_json TEXT CHECK (latest_observation_json IS NULL OR json_valid(latest_observation_json)),
  observed_at_ms INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  UNIQUE (machine_id, name),
  UNIQUE (id, machine_id),
  UNIQUE (id, runtime_identity_id),
  FOREIGN KEY (pool_id, machine_id)
    REFERENCES capacity_pools(id, machine_id) ON DELETE RESTRICT,
  FOREIGN KEY (provider_connection_id, backend_kind)
    REFERENCES provider_connections(id, backend_kind) ON DELETE RESTRICT,
  FOREIGN KEY (provider_connection_id, runtime_identity_id)
    REFERENCES provider_connections(id, runtime_identity_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  installation_id TEXT REFERENCES installations(installation_id) ON DELETE RESTRICT,
  allocation_id TEXT REFERENCES allocations(id) ON DELETE RESTRICT,
  machine_id TEXT REFERENCES machines(id) ON DELETE RESTRICT,
  node_id TEXT REFERENCES nodes(id) ON DELETE RESTRICT,
  image_artifact_id TEXT REFERENCES image_artifacts(id) ON DELETE RESTRICT,
  runtime_identity_id TEXT REFERENCES runtime_identities(id) ON DELETE RESTRICT,
  connection_revision_id TEXT REFERENCES provider_connection_revisions(id) ON DELETE RESTRICT,
  generation INTEGER CHECK (generation IS NULL OR generation > 0),
  control_version INTEGER CHECK (control_version IS NULL OR control_version > 0),
  machine_epoch INTEGER CHECK (machine_epoch IS NULL OR machine_epoch > 0),
  controller_epoch INTEGER NOT NULL CHECK (controller_epoch > 0),
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  step_key TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'planned'
    CHECK (state IN ('planned', 'running', 'succeeded', 'failed', 'unknown', 'cancelled')),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  owner_token TEXT,
  locked_until_ms INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  next_check_at_ms INTEGER NOT NULL CHECK (next_check_at_ms >= 0),
  deadline_ms INTEGER,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  FOREIGN KEY (allocation_id, generation) REFERENCES allocations(id, generation) ON DELETE RESTRICT,
  FOREIGN KEY (allocation_id, runtime_identity_id) REFERENCES allocations(id, runtime_identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (node_id, runtime_identity_id) REFERENCES nodes(id, runtime_identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (connection_revision_id, runtime_identity_id)
    REFERENCES provider_connection_revisions(id, verified_runtime_identity_id) ON DELETE RESTRICT,
  CHECK ((connection_revision_id IS NULL AND runtime_identity_id IS NULL)
      OR (connection_revision_id IS NOT NULL AND runtime_identity_id IS NOT NULL)),
  CHECK ((installation_id IS NOT NULL) + (allocation_id IS NOT NULL)
       + (machine_id IS NOT NULL) + (node_id IS NOT NULL) = 1),
  CHECK (allocation_id IS NULL OR generation IS NOT NULL),
  CHECK (allocation_id IS NULL OR control_version IS NOT NULL),
  CHECK (machine_id IS NULL OR machine_epoch IS NOT NULL),
  CHECK ((owner_token IS NULL AND locked_until_ms IS NULL)
      OR (owner_token IS NOT NULL AND locked_until_ms IS NOT NULL))
) STRICT;

CREATE TABLE platform_network_deny_revisions (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL UNIQUE CHECK (revision > 0),
  -- NetworkDenyRule[]: {cidr, protocol: any|tcp|udp, ports: any|number[]}.
  -- Port-scoped rules let NAS data ports coexist with denied NAS management.
  management_deny_rules_json TEXT NOT NULL CHECK (json_valid(management_deny_rules_json)),
  reason TEXT NOT NULL,
  created_by_consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT;

CREATE TABLE plug_secret_cleanup(secret_ref TEXT PRIMARY KEY) STRICT;

CREATE TABLE policies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('machine', 'scheduler', 'lifecycle', 'consumer')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms)
) STRICT;

CREATE TABLE power_samples (
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  watts REAL CHECK (watts IS NULL OR watts >= 0),
  binding_id TEXT,
  PRIMARY KEY (machine_id, at_ms)
) STRICT;

CREATE TABLE private_cloud_scan_settings (
  site_id TEXT PRIMARY KEY,
  subnets_json TEXT NOT NULL CHECK (json_valid(subnets_json) AND json_array_length(subnets_json) > 0)
) STRICT;

CREATE TABLE profile_grant_revocations (
  id TEXT PRIMARY KEY,
  storage_profile_revision_id TEXT UNIQUE REFERENCES storage_profile_revisions(id) ON DELETE RESTRICT,
  network_profile_revision_id TEXT UNIQUE REFERENCES network_profile_revisions(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  created_by_consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  CHECK ((storage_profile_revision_id IS NOT NULL) + (network_profile_revision_id IS NOT NULL) = 1)
) STRICT;

CREATE TABLE provider_connection_revisions (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  endpoint_ref TEXT NOT NULL,
  provider_endpoint_id TEXT NOT NULL,
  secret_version_ref TEXT,
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  -- The same identity MUST be verified before making this revision current.
  verified_runtime_identity_id TEXT NOT NULL,
  verified_at_ms INTEGER NOT NULL CHECK (verified_at_ms >= 0),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (connection_id, revision),
  UNIQUE (id, connection_id),
  UNIQUE (id, verified_runtime_identity_id),
  FOREIGN KEY (connection_id, verified_runtime_identity_id)
    REFERENCES provider_connections(id, runtime_identity_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE provider_connections (
  id TEXT PRIMARY KEY,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('docker', 'hyperv', 'tart')),
  runtime_identity_id TEXT NOT NULL,
  current_revision_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  UNIQUE (id, backend_kind),
  UNIQUE (id, runtime_identity_id),
  FOREIGN KEY (runtime_identity_id, backend_kind)
    REFERENCES runtime_identities(id, backend_kind) ON DELETE RESTRICT,
  FOREIGN KEY (current_revision_id, id)
    REFERENCES provider_connection_revisions(id, connection_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE public_cloud_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  credential_ref TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE public_cloud_machine_accounts (
  machine_id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
  cloud_account_id TEXT NOT NULL REFERENCES public_cloud_accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE resolved_provision_contracts (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  selection_hash TEXT NOT NULL CHECK (length(selection_hash) = 64),
  resolved_at_ms INTEGER NOT NULL CHECK (resolved_at_ms >= 0),
  network_profile_revision_id TEXT NOT NULL REFERENCES network_profile_revisions(id) ON DELETE RESTRICT,
  platform_deny_revision_id TEXT NOT NULL REFERENCES platform_network_deny_revisions(id) ON DELETE RESTRICT,
  contract_hash TEXT NOT NULL CHECK (length(contract_hash) = 64),
  storage_bindings_json TEXT NOT NULL CHECK (json_valid(storage_bindings_json)),
  network_binding_json TEXT NOT NULL CHECK (json_valid(network_binding_json)),
  UNIQUE (id, node_id)
) STRICT;

CREATE TABLE retired_provider_credentials (
          revision_id TEXT PRIMARY KEY REFERENCES provider_connection_revisions(id) ON DELETE RESTRICT,
          verified_at_ms INTEGER NOT NULL CHECK (verified_at_ms >= 0)
        ) STRICT;

CREATE TABLE runtime_identities (
  id TEXT PRIMARY KEY,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('docker', 'hyperv', 'tart')),
  native_kind TEXT NOT NULL CHECK (native_kind IN ('docker_engine', 'hyperv_host', 'tart_host')),
  native_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (backend_kind, native_kind, native_id),
  UNIQUE (id, backend_kind),
  CHECK ((backend_kind = 'docker' AND native_kind = 'docker_engine')
      OR (backend_kind = 'hyperv' AND native_kind = 'hyperv_host')
      OR (backend_kind = 'tart' AND native_kind = 'tart_host'))
) STRICT;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  description TEXT NOT NULL,
  applied_at_ms INTEGER NOT NULL CHECK (applied_at_ms >= 0)
) STRICT;

CREATE TABLE smart_plugs (
  peripheral_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT,
  fingerprint TEXT,
  secret_ref TEXT,
  model TEXT,
  metered INTEGER CHECK (metered IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'offline', 'mismatch', 'relayOnly')),
  last_seen INTEGER,
  is_on INTEGER CHECK (is_on IN (0, 1)),
  watts REAL CHECK (watts >= 0),
  revision INTEGER NOT NULL DEFAULT 1,
  checked_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE (provider, device_id)
) STRICT;

CREATE TABLE storage_profile_revisions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES storage_profiles(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  -- Maps to StorageProfileRevision.protocol; object storage is a later adapter.
  kind TEXT NOT NULL CHECK (kind IN ('nfs', 'smb', 'local')),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  -- A versioned secret reference, never a mutable "latest" alias or plaintext.
  secret_version_ref TEXT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (profile_id, revision),
  UNIQUE (id, profile_id)
) STRICT;

CREATE TABLE storage_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  current_revision_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  FOREIGN KEY (current_revision_id, id)
    REFERENCES storage_profile_revisions(id, profile_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE system_maintenance (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  disk_state TEXT NOT NULL DEFAULT 'healthy' CHECK (disk_state IN ('healthy', 'low', 'full', 'unknown')),
  disk_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(disk_json)),
  runtime_disks_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(runtime_disks_json)),
  transports_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(transports_json)),
  recovery_json TEXT CHECK (recovery_json IS NULL OR json_valid(recovery_json)),
  reason TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at_ms INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE system_profile_samples (
  scope TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  uptime_ms INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  sample_json TEXT NOT NULL CHECK (json_valid(sample_json)),
  PRIMARY KEY (scope,resource_id,stream_id,uptime_ms),
  FOREIGN KEY (scope,resource_id) REFERENCES system_profiles(scope,resource_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE system_profiles (
  scope TEXT NOT NULL CHECK (scope IN ('host','engine')),
  resource_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 60),
  release_json TEXT NOT NULL CHECK (json_valid(release_json)),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  latest_at_ms INTEGER,
  process_id INTEGER,
  failure TEXT CHECK (failure IN ('source_changed','runtime_unavailable','unsupported_runtime')),
  PRIMARY KEY (scope,resource_id)
) STRICT;

CREATE TABLE ticket_storage_grants (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  storage_profile_revision_id TEXT NOT NULL REFERENCES storage_profile_revisions(id) ON DELETE RESTRICT,
  authorized_subpath TEXT NOT NULL,
  mount_path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('read_only', 'read_write')),
  grant_revision INTEGER NOT NULL DEFAULT 1 CHECK (grant_revision = 1),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (ticket_id, mount_path)
) STRICT;

CREATE TABLE ticket_tool_mounts (
  allocation_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  tool_id TEXT NOT NULL CHECK (
    length(tool_id) BETWEEN 1 AND 63
    AND tool_id NOT GLOB '*[^a-z0-9-]*'
    AND substr(tool_id, 1, 1) GLOB '[a-z]'
  ),
  operation_id TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL CHECK (length(digest) = 71 AND substr(digest, 1, 7) = 'sha256:'),
  created_at_ms INTEGER NOT NULL,
  mounted_at_ms INTEGER,
  PRIMARY KEY (allocation_id, generation, tool_id),
  FOREIGN KEY (allocation_id, generation) REFERENCES allocations(id, generation) ON DELETE CASCADE
) STRICT;

CREATE TABLE ticket_tool_unmounts (
 mount_operation_id TEXT PRIMARY KEY,
 operation_id TEXT NOT NULL UNIQUE,
 allocation_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation > 0),
 tool_id TEXT NOT NULL,
 digest TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 unmounted_at_ms INTEGER,
 FOREIGN KEY(allocation_id,generation) REFERENCES allocations(id,generation) ON DELETE CASCADE
) STRICT;

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  image_version_id TEXT NOT NULL REFERENCES image_versions(id) ON DELETE RESTRICT,
  network_profile_revision_id TEXT NOT NULL REFERENCES network_profile_revisions(id) ON DELETE RESTRICT,
  phase TEXT NOT NULL DEFAULT 'queued'
    CHECK (phase IN ('queued', 'reserved', 'provisioning', 'ready', 'releasing', 'released')),
  terminal_reason TEXT CHECK (terminal_reason IS NULL OR terminal_reason IN (
    'consumer_release', 'consumer_cancel', 'queue_timeout', 'provision_timeout',
    'provision_failed', 'unclaimed_timeout', 'lease_expired', 'max_lifetime',
    'resource_lost', 'admin_revoke')),
  cleanup_status TEXT NOT NULL DEFAULT 'not_needed'
    CHECK (cleanup_status IN ('not_needed', 'pending', 'running', 'blocked', 'complete')),
  -- v1.2 contracts: normalized AcceptedAcquireRequest (resolved image/defaults
  -- and ResourceContract), not the public shorthand input. request_hash is the
  -- canonical original input hash used for idempotency before re-resolution.
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  accepted_contract_json TEXT NOT NULL CHECK (json_valid(accepted_contract_json)),
  requested_cpu_millis INTEGER NOT NULL CHECK (requested_cpu_millis > 0),
  requested_memory_mib INTEGER NOT NULL CHECK (requested_memory_mib > 0),
  requested_scratch_mib INTEGER NOT NULL CHECK (requested_scratch_mib >= 0),
  client_ref TEXT,
  scheduling_reason_json TEXT CHECK (scheduling_reason_json IS NULL OR json_valid(scheduling_reason_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  queue_deadline_ms INTEGER NOT NULL CHECK (queue_deadline_ms > created_at_ms),
  provision_deadline_ms INTEGER,
  ready_at_ms INTEGER,
  termination_requested_at_ms INTEGER,
  released_at_ms INTEGER,
  CHECK ((phase IN ('releasing', 'released') AND terminal_reason IS NOT NULL)
      OR (phase NOT IN ('releasing', 'released') AND terminal_reason IS NULL)),
  CHECK (phase <> 'released' OR cleanup_status IN ('not_needed', 'complete')),
  CHECK ((phase = 'released' AND released_at_ms IS NOT NULL)
      OR (phase <> 'released' AND released_at_ms IS NULL)),
  CHECK (phase <> 'ready' OR ready_at_ms IS NOT NULL)
) STRICT;

-- Indexes

CREATE UNIQUE INDEX agents_one_host_per_machine ON agents(machine_id) WHERE kind = 'host';

CREATE UNIQUE INDEX agents_one_runtime_per_node ON agents(node_id) WHERE kind = 'runtime';

CREATE UNIQUE INDEX allocation_power_active ON operations(allocation_id)
 WHERE kind='environment.power' AND state IN ('planned','running','unknown');

CREATE INDEX allocations_by_machine ON allocations(machine_id, cleanup_status);

CREATE INDEX allocations_by_node ON allocations(node_id, cleanup_status);

CREATE INDEX audit_by_target ON audit_entries(target_type, target_id, id);

CREATE UNIQUE INDEX capacity_pools_one_root_per_machine
  ON capacity_pools(machine_id) WHERE parent_allocation_id IS NULL;

CREATE INDEX claims_by_pool ON capacity_claims(pool_id, state);

CREATE UNIQUE INDEX claims_one_live_component
  ON capacity_claims(allocation_id, pool_id, component) WHERE state <> 'released';

CREATE INDEX commands_pending ON agent_commands(agent_id, state, sequence);

CREATE INDEX credentials_by_consumer ON consumer_credentials(consumer_id);

CREATE UNIQUE INDEX environment_power_active ON operations(machine_id)
 WHERE kind='environment.power' AND state IN ('planned','running','unknown');

CREATE INDEX events_by_aggregate ON events(aggregate_type, aggregate_id, id);

CREATE INDEX events_by_consumer ON events(consumer_id, id);

CREATE INDEX gui_sessions_by_consumer ON gui_sessions(consumer_id, revoked_at_ms, expires_at_ms);

CREATE INDEX hitchlet_ticket_relations_parent ON hitchlet_ticket_relations(parent_ticket_id,ticket_id);

CREATE INDEX hitchlet_ticket_relations_root ON hitchlet_ticket_relations(root_ticket_id,ticket_id);

CREATE INDEX holds_active ON holds(machine_id, released_at_ms, expires_at_ms);

CREATE INDEX host_retirements_identity ON host_retirements(host_identity);

CREATE INDEX lease_profile_events_window ON lease_profile_events(lease_id, observed_at_ms);

CREATE INDEX lease_profile_samples_window ON lease_profile_samples(lease_id, observed_at_ms, sequence);

CREATE INDEX lease_profiles_active ON lease_profiles(enabled, state);

CREATE INDEX lease_profiles_ticket ON lease_profiles(ticket_id, opened_at_ms DESC);

CREATE UNIQUE INDEX lease_renewals_one_pending ON lease_renewals(lease_id) WHERE state = 'pending';

CREATE INDEX leases_due ON leases(state, expires_at_ms);

CREATE INDEX leases_unclaimed ON leases(state, claim_by_ms) WHERE claimed_at_ms IS NULL;

CREATE UNIQUE INDEX managed_resources_provider_identity
  ON managed_resources(node_id, kind, provider_id)
  WHERE provider_id IS NOT NULL AND ownership = 'owned';

CREATE INDEX nodes_by_machine ON nodes(machine_id, admission);

CREATE INDEX nodes_by_pool ON nodes(pool_id);

CREATE INDEX nodes_runtime_membership ON nodes(runtime_identity_id);

CREATE INDEX operations_by_allocation ON operations(allocation_id, state);

CREATE UNIQUE INDEX operations_installation_step
  ON operations(installation_id, kind, step_key) WHERE installation_id IS NOT NULL;

CREATE INDEX operations_runnable ON operations(state, next_check_at_ms);

CREATE INDEX power_sample_retention ON power_samples(at_ms);

CREATE INDEX renewals_due ON lease_renewals(state, decision_deadline_ms);

CREATE INDEX resources_by_allocation ON managed_resources(allocation_id, observed_state);

CREATE INDEX system_profile_samples_retention ON system_profile_samples(at_ms);

CREATE INDEX system_profile_samples_window ON system_profile_samples(scope,resource_id,at_ms);

CREATE INDEX ticket_tool_unmounts_allocation
 ON ticket_tool_unmounts(allocation_id,generation,tool_id,created_at_ms);

CREATE INDEX tickets_by_consumer ON tickets(consumer_id, phase, created_at_ms);

CREATE INDEX tickets_queue ON tickets(phase, queue_deadline_ms, created_at_ms);

CREATE INDEX validations_by_artifact ON image_validations(image_artifact_id, state, created_at_ms);

-- Views

CREATE VIEW pools_with_vm_ancestor AS
WITH RECURSIVE guest_pool(id) AS (
  SELECT pool.id
  FROM capacity_pools pool
  JOIN allocations parent ON parent.id=pool.parent_allocation_id
  JOIN image_artifacts image ON image.id=parent.image_artifact_id
  WHERE image.environment_kind='vm'
  UNION
  SELECT child.id
  FROM guest_pool ancestor
  JOIN nodes node ON node.pool_id=ancestor.id
  JOIN allocations parent ON parent.node_id=node.id
  JOIN capacity_pools child ON child.parent_allocation_id=parent.id
)
SELECT id FROM guest_pool;

-- Triggers

CREATE TRIGGER active_native_runtime_unique BEFORE INSERT ON nodes
WHEN EXISTS(SELECT 1 FROM nodes previous WHERE previous.runtime_identity_id=NEW.runtime_identity_id
  AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=previous.machine_id AND r.retired_at_ms IS NOT NULL))
BEGIN SELECT RAISE(ABORT,'runtime already has an active node'); END;

CREATE TRIGGER allocation_contract_write_once BEFORE UPDATE OF resolved_provision_contract_id ON allocations
WHEN OLD.resolved_provision_contract_id IS NOT NULL
 AND NEW.resolved_provision_contract_id IS NOT OLD.resolved_provision_contract_id
BEGIN SELECT RAISE(ABORT, 'resolved provision binding is write-once'); END;

CREATE TRIGGER allocation_identity_no_update BEFORE UPDATE OF purpose, ticket_id, image_validation_id, node_id, machine_id,
  runtime_identity_id, image_artifact_id, generation ON allocations
WHEN NEW.purpose IS NOT OLD.purpose OR NEW.ticket_id IS NOT OLD.ticket_id
  OR NEW.image_validation_id IS NOT OLD.image_validation_id OR NEW.node_id IS NOT OLD.node_id
  OR NEW.machine_id IS NOT OLD.machine_id OR NEW.runtime_identity_id IS NOT OLD.runtime_identity_id
  OR NEW.image_artifact_id IS NOT OLD.image_artifact_id OR NEW.generation IS NOT OLD.generation
BEGIN SELECT RAISE(ABORT, 'allocation identity and accepted contract are immutable'); END;

CREATE TRIGGER allocation_maintenance_gate BEFORE INSERT ON allocations
WHEN EXISTS(SELECT 1 FROM system_maintenance WHERE paused=1 OR disk_state<>'healthy' OR recovery_json IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'new allocation is paused'); END;

CREATE TRIGGER allocation_operation_intent_no_update BEFORE UPDATE OF intent_json ON operations
WHEN OLD.kind IN ('allocation.provision','allocation.cleanup') AND NEW.intent_json IS NOT OLD.intent_json
BEGIN SELECT RAISE(ABORT, 'allocation operation intent is immutable'); END;

CREATE TRIGGER cache_maintenance_gate BEFORE INSERT ON operations
WHEN NEW.kind='image-cache.pull' AND EXISTS(SELECT 1 FROM system_maintenance WHERE paused=1 OR disk_state<>'healthy' OR recovery_json IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'new prewarm is paused'); END;

CREATE TRIGGER child_pool_requires_infrastructure_insert BEFORE INSERT ON capacity_pools
WHEN NEW.parent_allocation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM allocations a JOIN image_artifacts i ON i.id=a.image_artifact_id
  WHERE a.id=NEW.parent_allocation_id AND i.environment_kind='vm'
    AND (a.purpose='infrastructure' OR EXISTS(
      SELECT 1 FROM tickets t WHERE t.id=a.ticket_id AND t.consumer_id='32d0756d-34ee-42e3-96bb-467871be0f01')))
BEGIN SELECT RAISE(ABORT,'child pool requires a platform VM'); END;

CREATE TRIGGER child_pool_requires_infrastructure_update BEFORE UPDATE OF parent_allocation_id ON capacity_pools
WHEN NEW.parent_allocation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM allocations a JOIN image_artifacts i ON i.id=a.image_artifact_id
  WHERE a.id=NEW.parent_allocation_id AND i.environment_kind='vm'
    AND (a.purpose='infrastructure' OR EXISTS(
      SELECT 1 FROM tickets t WHERE t.id=a.ticket_id AND t.consumer_id='32d0756d-34ee-42e3-96bb-467871be0f01')))
BEGIN SELECT RAISE(ABORT,'child pool requires a platform VM'); END;

CREATE TRIGGER connection_identity_no_update BEFORE UPDATE OF runtime_identity_id, backend_kind ON provider_connections
WHEN NEW.runtime_identity_id IS NOT OLD.runtime_identity_id OR NEW.backend_kind IS NOT OLD.backend_kind
BEGIN SELECT RAISE(ABORT, 'connection runtime identity is immutable'); END;

CREATE TRIGGER connection_revision_no_delete BEFORE DELETE ON provider_connection_revisions
BEGIN SELECT RAISE(ABORT, 'connection revision is immutable'); END;

CREATE TRIGGER connection_revision_no_update BEFORE UPDATE ON provider_connection_revisions
BEGIN SELECT RAISE(ABORT, 'connection revision is immutable'); END;

CREATE TRIGGER hitchlet_ticket_delegation_immutable
BEFORE UPDATE ON hitchlet_ticket_relations
BEGIN SELECT RAISE(ABORT,'Immutable Ticket delegation'); END;

CREATE TRIGGER hyperv_base_draining_no_new_claim
BEFORE INSERT ON capacity_claims
WHEN EXISTS (
  SELECT 1 FROM capacity_pools p JOIN hyperv_ubuntu_bases b ON b.allocation_id=p.parent_allocation_id
  WHERE p.id=NEW.pool_id AND b.release_requested_at_ms IS NOT NULL
)
BEGIN SELECT RAISE(ABORT,'Hyper-V base is draining'); END;

CREATE TRIGGER network_revision_no_delete BEFORE DELETE ON network_profile_revisions
BEGIN SELECT RAISE(ABORT, 'network revision is immutable'); END;

CREATE TRIGGER network_revision_no_update BEFORE UPDATE ON network_profile_revisions
BEGIN SELECT RAISE(ABORT, 'network revision is immutable'); END;

CREATE TRIGGER node_runtime_no_update BEFORE UPDATE OF runtime_identity_id ON nodes
WHEN NEW.runtime_identity_id IS NOT OLD.runtime_identity_id
BEGIN SELECT RAISE(ABORT, 'node runtime identity is immutable'); END;

CREATE TRIGGER operation_connection_no_update BEFORE UPDATE OF runtime_identity_id, connection_revision_id ON operations
WHEN NEW.runtime_identity_id IS NOT OLD.runtime_identity_id OR NEW.connection_revision_id IS NOT OLD.connection_revision_id
BEGIN SELECT RAISE(ABORT, 'operation connection binding is immutable'); END;

CREATE TRIGGER platform_deny_revision_no_delete BEFORE DELETE ON platform_network_deny_revisions
BEGIN SELECT RAISE(ABORT, 'platform deny revision is immutable'); END;

CREATE TRIGGER platform_deny_revision_no_update BEFORE UPDATE ON platform_network_deny_revisions
BEGIN SELECT RAISE(ABORT, 'platform deny revision is immutable'); END;

CREATE TRIGGER profile_revocation_no_delete BEFORE DELETE ON profile_grant_revocations
BEGIN SELECT RAISE(ABORT, 'profile revocation is immutable'); END;

CREATE TRIGGER profile_revocation_no_update BEFORE UPDATE ON profile_grant_revocations
BEGIN SELECT RAISE(ABORT, 'profile revocation is immutable'); END;

CREATE TRIGGER provision_contract_no_delete BEFORE DELETE ON resolved_provision_contracts
WHEN EXISTS (SELECT 1 FROM allocations WHERE resolved_provision_contract_id=OLD.id)
BEGIN SELECT RAISE(ABORT, 'referenced provision contract cannot be purged'); END;

CREATE TRIGGER provision_contract_no_update BEFORE UPDATE ON resolved_provision_contracts
BEGIN SELECT RAISE(ABORT, 'resolved provision contract is immutable'); END;

CREATE TRIGGER renewal_final_no_update BEFORE UPDATE ON lease_renewals
WHEN OLD.state IN ('confirmed', 'rejected', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'final renewal decision is immutable'); END;

CREATE TRIGGER reset_idle_on_claim AFTER INSERT ON capacity_claims WHEN NEW.state<>'released'
BEGIN UPDATE machines SET energy_idle_since_ms=NULL WHERE id=(SELECT machine_id FROM capacity_pools WHERE id=NEW.pool_id); END;

CREATE TRIGGER reset_idle_on_hold AFTER INSERT ON holds
BEGIN UPDATE machines SET energy_idle_since_ms=NULL WHERE id=NEW.machine_id; END;

CREATE TRIGGER retiring_machine_cannot_add_node BEFORE INSERT ON nodes
WHEN EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=NEW.machine_id)
BEGIN SELECT RAISE(ABORT,'retiring machine cannot add a node'); END;

CREATE TRIGGER retiring_machine_cannot_admit BEFORE UPDATE OF admission ON machines
WHEN NEW.admission='enabled' AND EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'retiring machine cannot admit work'); END;

CREATE TRIGGER runtime_identity_no_delete BEFORE DELETE ON runtime_identities
BEGIN SELECT RAISE(ABORT, 'runtime identity is immutable'); END;

CREATE TRIGGER runtime_identity_no_update BEFORE UPDATE ON runtime_identities
BEGIN SELECT RAISE(ABORT, 'runtime identity is immutable'); END;

CREATE TRIGGER storage_grant_no_delete BEFORE DELETE ON ticket_storage_grants
WHEN EXISTS (SELECT 1 FROM tickets WHERE id=OLD.ticket_id AND phase<>'released')
BEGIN SELECT RAISE(ABORT, 'active storage grant cannot be purged'); END;

CREATE TRIGGER storage_grant_no_update BEFORE UPDATE ON ticket_storage_grants
BEGIN SELECT RAISE(ABORT, 'accepted storage grant is immutable'); END;

CREATE TRIGGER storage_revision_no_delete BEFORE DELETE ON storage_profile_revisions
BEGIN SELECT RAISE(ABORT, 'storage revision is immutable'); END;

CREATE TRIGGER storage_revision_no_update BEFORE UPDATE ON storage_profile_revisions
BEGIN SELECT RAISE(ABORT, 'storage revision is immutable'); END;

CREATE TRIGGER ticket_contract_no_update BEFORE UPDATE OF accepted_contract_json ON tickets
WHEN NEW.accepted_contract_json IS NOT OLD.accepted_contract_json
BEGIN SELECT RAISE(ABORT, 'accepted provision selection is immutable'); END;

CREATE TRIGGER ticket_maintenance_gate BEFORE INSERT ON tickets
WHEN EXISTS(SELECT 1 FROM system_maintenance WHERE paused=1 OR disk_state<>'healthy' OR recovery_json IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'new admission is paused'); END;

CREATE TRIGGER ticket_network_no_update BEFORE UPDATE OF network_profile_revision_id ON tickets
WHEN NEW.network_profile_revision_id IS NOT OLD.network_profile_revision_id
BEGIN SELECT RAISE(ABORT, 'accepted network revision is immutable'); END;

CREATE TRIGGER ticket_request_no_update BEFORE UPDATE OF consumer_id, image_version_id, request_json,
  request_hash, requested_cpu_millis, requested_memory_mib, requested_scratch_mib ON tickets
WHEN NEW.consumer_id IS NOT OLD.consumer_id OR NEW.image_version_id IS NOT OLD.image_version_id
  OR NEW.request_json IS NOT OLD.request_json OR NEW.request_hash IS NOT OLD.request_hash
  OR NEW.requested_cpu_millis IS NOT OLD.requested_cpu_millis
  OR NEW.requested_memory_mib IS NOT OLD.requested_memory_mib
  OR NEW.requested_scratch_mib IS NOT OLD.requested_scratch_mib
BEGIN SELECT RAISE(ABORT, 'accepted ticket request is immutable'); END;

CREATE TRIGGER validation_contract_no_update BEFORE UPDATE OF accepted_contract_json ON image_validations
WHEN NEW.accepted_contract_json IS NOT OLD.accepted_contract_json
BEGIN SELECT RAISE(ABORT, 'accepted validation selection is immutable'); END;

CREATE TRIGGER validation_report_no_update BEFORE UPDATE ON image_validations
WHEN OLD.state IN ('succeeded','failed','cancelled') AND
 (NEW.state IS NOT OLD.state OR NEW.test_outcome IS NOT OLD.test_outcome
  OR NEW.cleanup_status IS NOT OLD.cleanup_status OR NEW.report_id IS NOT OLD.report_id
  OR NEW.evidence_expires_at_ms IS NOT OLD.evidence_expires_at_ms
  OR NEW.finished_at_ms IS NOT OLD.finished_at_ms OR NEW.checks_json IS NOT OLD.checks_json
  OR NEW.scope_json IS NOT OLD.scope_json)
BEGIN SELECT RAISE(ABORT, 'completed validation report is immutable'); END;

CREATE TRIGGER validation_tested_evidence_no_update BEFORE UPDATE OF checks_json ON image_validations
WHEN json_type(OLD.checks_json,'$.testedEvidence') IS NOT NULL
 AND json_extract(NEW.checks_json,'$.testedEvidence') IS NOT json_extract(OLD.checks_json,'$.testedEvidence')
BEGIN SELECT RAISE(ABORT, 'tested validation evidence is immutable'); END;

CREATE TRIGGER vm_allocation_requires_host_capacity BEFORE INSERT ON allocations
WHEN EXISTS(SELECT 1 FROM image_artifacts image WHERE image.id=NEW.image_artifact_id AND image.environment_kind='vm')
  AND EXISTS(SELECT 1 FROM nodes node JOIN pools_with_vm_ancestor guest ON guest.id=node.pool_id WHERE node.id=NEW.node_id)
BEGIN SELECT RAISE(ABORT,'VM allocations cannot use capacity inside a VM'); END;

-- Initial state

INSERT INTO system_maintenance(singleton) VALUES (1);
INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (1, 'Initial recursive-domain schema', 0);
PRAGMA user_version = 1;
