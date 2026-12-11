variable "name_prefix" {
  description = "Prefix for resource names"
  type        = string
}

variable "environment" {
  description = "Environment name"
  type        = string
}

variable "frontend_bucket_id" {
  description = "Frontend S3 bucket ID"
  type        = string
}

variable "frontend_bucket_arn" {
  description = "Frontend S3 bucket ARN"
  type        = string
}

variable "domain_name" {
  description = "Domain name for CloudFront"
  type        = string
  default     = ""
}

variable "hosted_zone_id" {
  description = "Route53 hosted zone ID"
  type        = string
  default     = ""
}

variable "acm_certificate_arn" {
  description = "ACM certificate ARN for the apex domain, provisioned externally by scripts/acm.sh. Must be in us-east-1 (CloudFront requirement). When empty, CloudFront uses its default *.cloudfront.net certificate and the alias record is not created."
  type        = string
  default     = ""
}

variable "tags" {
  description = "Common tags"
  type        = map(string)
  default     = {}
}

# Optional: extra CloudFront distribution ARNs that should also be allowed
# to read from the frontend S3 bucket. Use this when a separate CF (e.g.
# the public alias dist that lives outside this terraform state) needs OAC
# access. Without this, terraform's bucket policy would lock those CFs out.
variable "extra_distribution_arns" {
  description = "Additional CloudFront distribution ARNs to grant s3:GetObject on the frontend bucket."
  type        = list(string)
  default     = []
}

# Optional: WAFv2 Web ACL ARN to associate with the distribution. Must be
# CLOUDFRONT-scope and in us-east-1. When empty, no WAF is attached.
variable "web_acl_arn" {
  description = "WAFv2 Web ACL ARN (CLOUDFRONT scope) to associate with the distribution."
  type        = string
  default     = ""
}

# ============================================================================
# API ORIGIN — so the SPA can reach the backend on its OWN hostname
# ============================================================================
# WHY THIS EXISTS. The frontend client is
# `axios.create({ baseURL: import.meta.env.VITE_API_URL || "" })`, i.e. RELATIVE
# paths. With no /api/* behaviour on this distribution, every `/api/v1/...` call
# was answered by the S3 origin's SPA fallback: index.html with status **200**.
# The app then had no usable response and `DataSourceIndicator.tsx`
# (`sources[id]?.status ?? 'not_probed'`) rendered all 63 data sources as
# unknown. Measured on the deployed demo 2026-11-18.
#
# Worth stating because it defeats the obvious check: a 200 carrying HTML is
# indistinguishable from an empty result at the call site, so every status-code
# probe read healthy for a month.
#
# Both default to "" so the module stays backward compatible: with either unset,
# no API origin and no /api/* behaviour are created and the distribution behaves
# exactly as before.
variable "api_origin_domain_name" {
  description = "Regional domain of the API Gateway that fronts the backend, e.g. <api-id>.execute-api.<region>.amazonaws.com. When empty, no /api/* behaviour is created."
  type        = string
  default     = ""
}

variable "api_origin_path" {
  description = "Stage path prefix on the API origin, e.g. /dev. CloudFront appends the viewer path to this, so the backend receives /dev/api/v1/... which it strips via ROOT_PATH."
  type        = string
  default     = ""
}
