# ============================================================================
# Scope attribution indexes — READ THE ROUTING NOTE FIRST
# ============================================================================
# Three tables below carry an index on a scope-join attribute:
#
#   business-cases  scope-use-case-index  hash scope_use_case_id
#   deployments     scope-use-case-index  hash scope_use_case_id
#   prioritization  foundry-slug-index    hash foundry_slug
#
# ROUTING: THESE ARE NOT THE TABLES THE BACKEND READS. Nothing shipped can reach
# the three indexes below, and that is the first thing to know about them.
#
# This module is instantiated exactly once, by `module "dynamodb"` in
# infrastructure/main.tf, which passes
# name_prefix = "${var.project_name}-cp-${var.environment}-<account6>". So every
# table declared here is named ava-cp-<env>-<acct>-prioritization,
# ava-cp-<env>-<acct>-business-cases, ava-cp-<env>-<acct>-deployments, and so on.
#
# The names the backend actually resolves are the fsi-control-plane-* set. They
# are the defaults in backend/src/core/config.py (PRIORITIZATION_TABLE_NAME,
# BUSINESS_CASES_TABLE_NAME, DEPLOYMENTS_TABLE_NAME, ...) and the deployed dev ECS
# task definition sets the same env vars to the same fsi-control-plane-* values.
# Those tables are declared INLINE in environments/dev/main.tf -
# aws_dynamodb_table.deployments, plus business_cases and prioritization inside
# the aws_dynamodb_table.control_plane for_each over local.control_plane_tables -
# and every one of them declares pk/sk only, with no global_secondary_index at
# all. environments/dev/main.tf does not call this module; it sources only
# modules/litellm and modules/bastion.
#
# Why that matters more than it looks: a Phase 1 read that names one of these
# indexes against a live table, e.g.
#   Query(TableName="fsi-control-plane-prioritization", IndexName="foundry-slug-index")
# gets ValidationException "The table does not have the specified index". The
# scope resolver classifies any such failure as outcome 4 (live=false,
# source="unavailable"), which is the correct degradation and therefore a SILENT
# one: every scope lookup would report attribution as permanently UNKNOWN while
# Terraform reports three healthy indexes, provisioned and billed on tables no
# reader touches. Do not add an IndexName= Query for any of these three until the
# index exists on the table that Query literally names.
#
# Two further scope indexes that Phase 0 called for exist NOWHERE, because their
# tables are not declared in this module in any form: fsi-control-plane-govern-operations
# (incidents, changes, SLAs) and fsi-control-plane-finops-spend. Both are inline in
# environments/dev/main.tf. Carrying all five indexes over to that root is
# outstanding work, not work this file can do - consistent with README.md in the
# infrastructure directory, which already records that no Govern table is declared
# in this module.
#
# Everything below this line describes the indexes as declared here, and applies
# unchanged to the fsi-control-plane-* copies once they are added.
#
# EVERY ONE OF THEM IS SPARSE, AND THAT IS DELIBERATE. DynamoDB projects an item
# into a GSI only when the item carries every attribute in that index's key
# schema. The backend omits these attributes entirely rather than writing null or
# "" when the value is unknown (a null or empty string in a GSI key attribute is
# rejected outright by PutItem, and a sentinel in a join key is a fabricated
# join). So each index holds ATTRIBUTED ROWS ONLY. Absent from it are:
#   - every record written before the attribute existed, which picks it up only
#     the next time its normal update path re-puts it (there is no backfill and
#     none is planned), and
#   - every record whose scope genuinely could not be resolved.
#
# CONSEQUENCE FOR READING CODE, wherever a given one of these indexes ends up
# existing: a Query against it is NOT a population. It returns 200 and an
# empty result set both when an initiative truly has no rows and when its rows
# were simply never re-saved, and those two facts are unrecoverable from the
# response alone. Any count, rate or cost derived from one of these indexes must
# therefore be labelled as a count of attributed rows and must publish the
# unattributed remainder beside it (obtainable as the full-partition total minus
# the indexed rows), and must not be published as measured coverage of the table.
# Rendering "0 incidents" for an initiative that has sixteen is worse than
# rendering nothing.
#
# Shape decisions, uniform across all three:
#   - Hash key only, no range key, matching the sibling status-index. The sort key
#     on all three tables is a constant ("LATEST" for business cases and
#     prioritization, "META" for deployments), so a range key would add no
#     ordering and would only make the key schema harder to change later.
#   - projection_type = "ALL", matching the sibling status-index, and here it is
#     also the only projection that pays for itself: all three services rehydrate
#     the domain object from the `data` JSON blob (or, for deployments, from the
#     whole splatted item), so KEYS_ONLY or INCLUDE would force a fetch-back to
#     the base table for every hit while saving almost no storage, since `data` is
#     substantially the entire item.
#   - No read_capacity / write_capacity. Every table in this module is
#     PAY_PER_REQUEST, which the index inherits; setting index capacity on an
#     on-demand table fails the apply.
# ============================================================================

# ============================================================================
# App Factory Submissions Table
# ============================================================================

resource "aws_dynamodb_table" "app_factory" {
  name         = "${var.name_prefix}-app-factory"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-app-factory"
  })
}

# ============================================================================
# Application Catalog Table
# ============================================================================

resource "aws_dynamodb_table" "application_catalog" {
  name         = "${var.name_prefix}-application-catalog"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "application_id"
  range_key    = "version"

  attribute {
    name = "application_id"
    type = "S"
  }

  attribute {
    name = "version"
    type = "S"
  }

  attribute {
    name = "template_id"
    type = "S"
  }

  attribute {
    name = "created_at"
    type = "S"
  }

  # GSI for querying by template
  global_secondary_index {
    name            = "TemplateIndex"
    hash_key        = "template_id"
    range_key       = "created_at"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-application-catalog"
  })
}

# ============================================================================
# Deployment Metadata Table
# ============================================================================

resource "aws_dynamodb_table" "deployment_metadata" {
  name         = "${var.name_prefix}-deployment-metadata"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "deployment_id"
  range_key    = "timestamp"

  attribute {
    name = "deployment_id"
    type = "S"
  }

  attribute {
    name = "timestamp"
    type = "S"
  }

  attribute {
    name = "application_id"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  # GSI for querying deployments by application
  global_secondary_index {
    name            = "ApplicationIndex"
    hash_key        = "application_id"
    range_key       = "timestamp"
    projection_type = "ALL"
  }

  # GSI for querying deployments by status
  global_secondary_index {
    name            = "StatusIndex"
    hash_key        = "status"
    range_key       = "timestamp"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-deployment-metadata"
  })
}

# ============================================================================
# Deployments Table (Control Plane Overhaul)
# ============================================================================

resource "aws_dynamodb_table" "deployments" {
  name         = "${var.name_prefix}-deployments"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  attribute {
    name = "scope_use_case_id"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  # Deployment -> the uc- registered use case it was deployed for. SPARSE, but with
  # no legacy tail to catch up: this table holds no deployment records, so the index
  # is complete from its first write onward - for deployments whose scope actually
  # resolved. (The emptiness is true of the live fsi-control-plane-deployments table
  # too; neither has ever held a row.) See the scope attribution preamble at the top
  # of this file, and note especially that this index is NOT the one a backend Query
  # would hit - the live table has no such index yet.
  global_secondary_index {
    name            = "scope-use-case-index"
    hash_key        = "scope_use_case_id"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-deployments"
  })
}

# ============================================================================
# Guardrails Table
# ============================================================================

resource "aws_dynamodb_table" "guardrails" {
  name         = "${var.name_prefix}-guardrails"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-guardrails"
  })
}

# ============================================================================
# Policies Table — AgentCore resource-level operational policies
# ============================================================================

resource "aws_dynamodb_table" "policies" {
  name         = "${var.name_prefix}-policies"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-policies"
  })
}

# ============================================================================
# Prioritization Table — use cases + scores for the Plan / Prioritization page
# ============================================================================

resource "aws_dynamodb_table" "prioritization" {
  name         = "${var.name_prefix}-prioritization"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  attribute {
    name = "foundry_slug"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  # Foundry slug -> the uc- use case that claims it. This is the shape the scope
  # resolver wants, so that resolving a slug stops meaning scan-the-whole-table -
  # but it does NOT serve the resolver today, because the resolver reads
  # fsi-control-plane-prioritization, declared in environments/dev/main.tf, which
  # has no index. That is why slug_map() is specified as a Scan with a
  # begins_with("USECASE#") filter and not a Query: the Scan is correct against
  # both tables, and switching it to IndexName="foundry-slug-index" before the live
  # table has that index turns every lookup into a permanent live=false. See the
  # routing note in the preamble at the top of this file.
  # SPARSE: only use cases that have declared a slug appear, so a slug absent from
  # this index is "claimed by nobody", NOT "no such slug" - and a read failure is
  # neither. The resolver must keep those three outcomes distinct. Note the index
  # cannot enforce one-slug-one-use-case: a GSI has no uniqueness constraint, so a
  # Query can legitimately return two claimants and the resolver has to refuse to
  # pick. Uniqueness, if wanted, needs a UCSLUG#<slug> marker item written with a
  # conditional put. See the scope attribution preamble at the top of this file.
  global_secondary_index {
    name            = "foundry-slug-index"
    hash_key        = "foundry_slug"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-prioritization"
  })
}

# ============================================================================
# Maturity Assessment Table — Plan / Maturity Assessment page
# ============================================================================

resource "aws_dynamodb_table" "maturity" {
  name         = "${var.name_prefix}-maturity"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-maturity"
  })
}

# ============================================================================
# Business Cases Table — Plan / Business Cases page
# ============================================================================

resource "aws_dynamodb_table" "business_cases" {
  name         = "${var.name_prefix}-business-cases"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  attribute {
    name = "scope_use_case_id"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  # Business case -> the uc- registered use case it justifies. Business cases have
  # had no foreign key to anything until now, so on day one this index holds none
  # of the existing rows. See the scope attribution preamble at the top of this
  # file before publishing any per-initiative figure read from it.
  global_secondary_index {
    name            = "scope-use-case-index"
    hash_key        = "scope_use_case_id"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-business-cases"
  })
}

# ============================================================================
# Knowledge Registry Table
# ============================================================================

resource "aws_dynamodb_table" "knowledge" {
  name         = "${var.name_prefix}-knowledge"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }
  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-knowledge"
  })
}
# Operating Model Table — Plan / Operating Model page
# ============================================================================

resource "aws_dynamodb_table" "operating_model" {
  name         = "${var.name_prefix}-operating-model"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-operating-model"
  })
}

# ============================================================================
# Organization Design Table — Plan / Organization Design page
# ============================================================================

resource "aws_dynamodb_table" "organization_design" {
  name         = "${var.name_prefix}-organization-design"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-organization-design"
  })
}

# ============================================================================
# MCP Servers registry — Build > MCP Servers page writes here
# ============================================================================
resource "aws_dynamodb_table" "mcp_servers" {
  name         = "${var.name_prefix}-mcp-servers"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "server_id"

  attribute {
    name = "server_id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-mcp-servers"
  })
}

# ============================================================================
# Identity Providers registry — Secure > Identity page writes here
# ============================================================================
resource "aws_dynamodb_table" "identity_providers" {
  name         = "${var.name_prefix}-identity-providers"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "provider_id"

  attribute {
    name = "provider_id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-identity-providers"
  })
}

# ============================================================================
# Approval Policies — Secure > Approval Policies page writes here.
# Each row is a rule: "when action X hits resource Y, require sign-off from
# role Z". Single-table, pk=policy_id. Low volume, PAY_PER_REQUEST.
# ============================================================================
resource "aws_dynamodb_table" "approval_policies" {
  name         = "${var.name_prefix}-approval-policies"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "policy_id"

  attribute {
    name = "policy_id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-approval-policies"
  })
}

# ============================================================================
# Approval Requests — Operate > Approval Queue page writes / reads here.
# Live queue of pending sign-offs. Single-table, pk=request_id. Volume is
# request-per-gated-action so PAY_PER_REQUEST fits until we outgrow it.
# ============================================================================
resource "aws_dynamodb_table" "approval_requests" {
  name         = "${var.name_prefix}-approval-requests"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "request_id"

  attribute {
    name = "request_id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-approval-requests"
  })
}

# ============================================================================
# A2A Agents registry — Build > A2A Agents page writes here
# ============================================================================
resource "aws_dynamodb_table" "a2a_agents" {
  name         = "${var.name_prefix}-a2a-agents"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "agent_id"

  attribute {
    name = "agent_id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-a2a-agents"
  })
}

# ============================================================================
# Evaluations Table (Operate → Evaluation)
# ============================================================================
# Stores evaluation suites (SUITE#<id>), runs (RUN#<id>), and cached pairwise
# comparisons (PAIRWISE#<a>::<b>) under a single prefixed hash key — the
# access pattern the evaluation service uses (point reads by pk, prefix scans
# with a projected summary for list pages).

resource "aws_dynamodb_table" "evaluations" {
  name         = "${var.name_prefix}-evaluations"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"

  attribute {
    name = "pk"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-evaluations"
  })
}

# ============================================================================
# Login Events Table (audit)
# ============================================================================
# Written by the Cognito PostAuthentication Lambda after every successful
# sign-in. Two access patterns supported:
#
#   1. Per-user history — Query(pk = USER#<sub>) sorted by sk (ISO ts).
#   2. Per-day report   — Query GSI by_date (event_date = YYYY-MM-DD).
#
# PITR is on because this is an audit-grade table; encryption at rest via
# AWS-managed KMS. PAY_PER_REQUEST matches the rest of the CP tables.

resource "aws_dynamodb_table" "login_events" {
  name         = "${var.name_prefix}-login-events"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "event_date"
    type = "S"
  }

  global_secondary_index {
    name            = "by_date"
    hash_key        = "event_date"
    range_key       = "sk"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-login-events"
  })
}
