"""Knowledge models — schemas for discovery and registration APIs."""

from pydantic import BaseModel, Field


# -----------------------------------------------------------------------------
# Discovery — Glue Catalog
# -----------------------------------------------------------------------------

class GlueTable(BaseModel):
    name: str
    table_type: str = ""


class GlueDatabase(BaseModel):
    name: str
    description: str = ""
    tables: list[GlueTable] = []


class GlueDatabaseListResponse(BaseModel):
    databases: list[GlueDatabase]

    # ── Honest-degrade triple. ADDITIVE: every field defaults, so existing callers and
    # the frontend are unaffected, but the response can now distinguish "this account has
    # no Glue databases" from "Glue could not be read". The route used to raise a 500
    # carrying the raw botocore message for the second case and return an empty list for
    # the first, with nothing in between for a PARTIAL read - and a partial read is the
    # normal outcome here, because tables are fetched per database and one refused
    # database used to leave that database with an empty table list and no trace.
    live: bool = Field(
        False,
        description="True only when every database AND its table list was read in full",
    )
    source: str = Field("unavailable-fallback", description="Data source description")
    note: str | None = Field(None, description="Caveat when the read was not complete")
    databases_attempted: int = Field(0, description="Databases the table walk was tried for")
    databases_measured: int = Field(0, description="Databases whose tables were fully read")
    databases_unmeasured: int = Field(
        0, description="Databases whose table walk failed; EXCLUDED, not zeroed"
    )


# -----------------------------------------------------------------------------
# Discovery — Athena
# -----------------------------------------------------------------------------

class AthenaWorkgroup(BaseModel):
    name: str
    state: str


class AthenaWorkgroupListResponse(BaseModel):
    workgroups: list[AthenaWorkgroup]

    # Same additive triple, same reason. `ListWorkGroups` was called WITHOUT pagination,
    # so this list was the first page presented as the whole set.
    live: bool = Field(False, description="True only when the workgroup walk completed")
    source: str = Field("unavailable-fallback", description="Data source description")
    note: str | None = Field(None, description="Caveat when the read was not complete")


# -----------------------------------------------------------------------------
# Registration
# -----------------------------------------------------------------------------

class DataLakeConfig(BaseModel):
    databases: list[str] = Field(..., min_length=1)
    athena_workgroup: str = Field(..., min_length=1)


class KnowledgeBaseConfig(BaseModel):
    # `model_id` is an AI model identifier (the Bedrock modelId used for retrieval
    # generation) - meaningful domain vocabulary, not a pydantic internal. Pydantic
    # reserves the `model_` prefix, so the namespace guard is disabled deliberately;
    # renaming the field would break the API contract the frontend reads.
    model_config = {"protected_namespaces": ()}

    knowledge_base_id: str = Field(..., min_length=1)
    model_id: str = Field(default="us.anthropic.claude-sonnet-4-20250514-v2:0")


class ContextSourceRef(BaseModel):
    """Reference to an already-registered Knowledge source to attach to a Context graph."""

    # The registration_id of a prior KnowledgeRegistration (Data Lake or Knowledge Base)
    registration_id: str = Field(..., min_length=1)
    extraction_depth: str = Field(
        default="STANDARD",
        description="For Knowledge Base sources: STANDARD (metadata + key terms) or DEEP (entities + relationships). Ignored for Data Lake sources.",
    )


class ContextGraphConfig(BaseModel):
    """Config body for Capabilities → Knowledge → Context registrations."""

    # Built-in ontology name — "Data", "Enterprise", or "Business Process".
    ontology: str = Field(default="Data")
    # One or more existing Data Lake / Knowledge Base registration_ids
    sources: list[ContextSourceRef] = Field(..., min_length=1)
    # Toggle in the Agent Integration tab — Context collects PutTrace from agents
    # when on. Default on, matching the service default.
    agentic_retrieval_feedback: bool = True


class KnowledgeRegistrationCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    type: str = "data_lake"  # "data_lake" | "knowledge_base" | "context"
    description: str = ""
    config: dict  # DataLakeConfig or KnowledgeBaseConfig or ContextGraphConfig fields as dict


class KnowledgeRegistration(BaseModel):
    registration_id: str
    name: str
    type: str
    description: str = ""
    status: str  # PROVISIONING | ACTIVE | FAILED | DELETING
    config: dict = {}
    gateway_endpoint: str = ""
    tools: list[str] = []
    mcp_server: str = ""
    iam_role_arn: str = ""
    runtime_id: str = ""
    gateway_id: str = ""
    target_id: str = ""
    error_message: str = ""
    created_at: str = ""
    updated_at: str = ""


class KnowledgeRegistrationListResponse(BaseModel):
    registrations: list[KnowledgeRegistration]
    total: int
