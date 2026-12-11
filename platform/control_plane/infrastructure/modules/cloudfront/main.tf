locals {
  # Stable id referenced by both the dynamic origin and the /api/* behaviour.
  api_origin_id = "apigw-control-plane"
}

# ============================================================================
# CloudFront Origin Access Control
# ============================================================================

resource "aws_cloudfront_origin_access_control" "main" {
  name                              = "${var.name_prefix}-oac"
  description                       = "OAC for Control Plane frontend"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# ============================================================================
# SPA ROUTING — a REWRITE, not an error mapping
# ============================================================================
# THIS REPLACES `custom_error_response` FOR 403/404, WHICH WAS ACTIVELY HARMFUL.
#
# Those blocks mapped 403 -> /index.html and 404 -> /index.html with
# ResponseCode 200, so SPA deep links resolved. But CloudFront custom error
# responses are DISTRIBUTION-WIDE and cannot be scoped to a cache behaviour, so
# the same rule rewrote every API error into a successful-looking HTML body.
# Four separate defects presented as data problems because of it, all measured
# on the deployed demo 2026-11-18/19:
#
#   1. Four routers missing from main.py's stage-prefixed mount block returned
#      404, which became 200 HTML, so the data-source tiles rendered
#      "not probed". A routing bug wearing a measurement gap's costume.
#   2. `/govern/marketplace-admin` crashed on `undefined.map`: a legitimate 403
#      (viewer role calling an operator route) arrived as 200 HTML, so
#      `.listings` was undefined. The real answer -- "you need the operator
#      role" -- never reached the UI.
#   3. A 401 reload loop in client.ts stayed hidden for as long as API calls
#      returned 200 HTML, because a 200 never reaches a 401 branch.
#   4. WAFv2 Bot Control 403s a non-browser agent, which this mapping turned
#      into a 200 -- so verification with curl reported success while every
#      request was blocked.
#
# A rewrite is strictly better because it is POSITIVE: it names the paths that
# should serve the app, instead of catching every failure in the distribution
# and assuming only SPA routes are in the net.
resource "aws_cloudfront_function" "spa_rewrite" {
  name    = "${var.name_prefix}-spa-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "Rewrites extensionless, non-/api paths to /index.html for SPA routing."
  publish = true
  code    = <<-EOT
    function handler(event) {
        var request = event.request;
        var uri = request.uri;

        // Defensive: this is associated with the DEFAULT behaviour only, so /api/*
        // traffic is routed to the API origin and never arrives here. Kept anyway,
        // because the cost of the association moving is that every API call silently
        // becomes index.html -- the exact failure this function exists to end.
        if (uri.indexOf('/api/') === 0) {
            return request;
        }

        // A last path segment containing a dot is a FILE request -- a chunk, a font,
        // an image. Those must keep their real status. Rewriting them to index.html
        // is how a stale asset reference turns into a page of HTML served as
        // JavaScript, failing later and further from the cause.
        var lastSlash = uri.lastIndexOf('/');
        var lastSegment = lastSlash === -1 ? uri : uri.substring(lastSlash + 1);
        if (lastSegment.indexOf('.') !== -1) {
            return request;
        }

        // Everything else is a client-side route: '/', '/govern',
        // '/govern/marketplace-admin'. Serve the shell and let the router resolve it.
        request.uri = '/index.html';
        return request;
    }
  EOT
}

# ============================================================================
# Managed policies for the API behaviour
# ============================================================================
# Looked up by name rather than hardcoded as ids, so the intent is readable.
data "aws_cloudfront_cache_policy" "caching_disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

# ============================================================================
# CloudFront Distribution
# ============================================================================

resource "aws_cloudfront_distribution" "main" {
  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  aliases             = var.domain_name != "" && var.hosted_zone_id != "" ? [var.domain_name] : []

  # WAFv2 Web ACL (CLOUDFRONT scope) — for the aws_cloudfront_distribution
  # resource, the `web_acl_id` field accepts the ARN of a WAFv2 ACL.
  web_acl_id = var.web_acl_arn != "" ? var.web_acl_arn : null

  origin {
    domain_name              = data.aws_s3_bucket.frontend.bucket_regional_domain_name
    origin_id                = "S3-${var.frontend_bucket_id}"
    origin_access_control_id = aws_cloudfront_origin_access_control.main.id
  }

  # The backend, reached through its API Gateway. Created only when the caller
  # supplies a domain, so the module stays backward compatible.
  dynamic "origin" {
    for_each = var.api_origin_domain_name != "" ? [1] : []
    content {
      domain_name = var.api_origin_domain_name
      origin_id   = local.api_origin_id
      origin_path = var.api_origin_path

      custom_origin_config {
        http_port  = 80
        https_port = 443
        # API Gateway is HTTPS-only; http-only here fails the origin handshake.
        origin_protocol_policy   = "https-only"
        origin_ssl_protocols     = ["TLSv1.2"]
        origin_read_timeout      = 60
        origin_keepalive_timeout = 5
      }
    }
  }

  default_cache_behavior {
    allowed_methods  = ["GET", "HEAD", "OPTIONS"]
    cached_methods   = ["GET", "HEAD"]
    target_origin_id = "S3-${var.frontend_bucket_id}"

    forwarded_values {
      query_string = false

      cookies {
        forward = "none"
      }
    }

    viewer_protocol_policy = "redirect-to-https"
    min_ttl                = 0
    default_ttl            = 3600
    max_ttl                = 86400
    compress               = true

    # SPA routing lives here now. See the function above for why this replaced
    # the 403/404 -> 200 custom_error_response blocks.
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa_rewrite.arn
    }
  }

  # ── /api/* -> the backend ──
  dynamic "ordered_cache_behavior" {
    for_each = var.api_origin_domain_name != "" ? [1] : []
    content {
      path_pattern     = "/api/*"
      target_origin_id = local.api_origin_id

      # All seven methods. The control plane has POST/PATCH/DELETE routes and
      # needs OPTIONS for preflight; a GET/HEAD-only behaviour turns every write
      # into a CloudFront 403 that never reaches the app.
      allowed_methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "OPTIONS", "DELETE"]
      cached_methods  = ["GET", "HEAD"]

      # CachingDisabled: these are authenticated, per-user API reads. A shared
      # CloudFront cache would serve one caller's response to another, and the
      # honesty work in this platform is worthless if the transport invents
      # staleness underneath it.
      cache_policy_id = data.aws_cloudfront_cache_policy.caching_disabled.id

      # AllViewerExceptHostHeader IS NOT OPTIONAL. API Gateway validates the Host
      # header against its own domain and returns 403 on a mismatch, so
      # forwarding the viewer's Host (the CloudFront alias) breaks every call.
      # "AllViewer" is the obvious choice and the wrong one.
      origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id

      viewer_protocol_policy = "redirect-to-https"
      compress               = true
    }
  }

  # NO custom_error_response FOR 403/404 ON PURPOSE.
  # They are distribution-wide and cannot be scoped to a behaviour, so they
  # rewrote every API error into a 200 carrying index.html. SPA routing is the
  # spa_rewrite function above; API errors now reach the browser intact.
  # Re-adding these blocks silently re-breaks all four defects listed on that
  # function.

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = var.acm_certificate_arn == ""
    acm_certificate_arn            = var.acm_certificate_arn != "" ? var.acm_certificate_arn : null
    ssl_support_method             = var.acm_certificate_arn != "" ? "sni-only" : null
    minimum_protocol_version       = "TLSv1.2_2021"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-distribution"
  })
}

# ============================================================================
# S3 Bucket Policy for CloudFront OAC
# ============================================================================

resource "aws_s3_bucket_policy" "frontend_cloudfront" {
  bucket = var.frontend_bucket_id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontOAC"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.amazonaws.com"
        }
        Action   = "s3:GetObject"
        Resource = "${var.frontend_bucket_arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = concat([aws_cloudfront_distribution.main.arn], var.extra_distribution_arns)
          }
        }
      }
    ]
  })
}

# ============================================================================
# ACM Certificate for CloudFront
# ============================================================================
# Cert is provisioned by scripts/acm.sh (Option A ownership split) and passed
# in as var.acm_certificate_arn. Terraform does not own the cert lifecycle.
# The DNS-01 validation CNAME is also created by acm.sh directly in Route 53
# via the AWS CLI, so no aws_route53_record.cloudfront_cert_validation
# resource is needed here.

# ============================================================================
# Route53 Record for CloudFront (Optional)
# ============================================================================

resource "aws_route53_record" "cloudfront" {
  count   = var.domain_name != "" && var.hosted_zone_id != "" && var.acm_certificate_arn != "" ? 1 : 0
  zone_id = var.hosted_zone_id
  name    = var.domain_name
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.main.domain_name
    zone_id                = aws_cloudfront_distribution.main.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "cloudfront_aaaa" {
  count   = var.domain_name != "" && var.hosted_zone_id != "" && var.acm_certificate_arn != "" ? 1 : 0
  zone_id = var.hosted_zone_id
  name    = var.domain_name
  type    = "AAAA"

  alias {
    name                   = aws_cloudfront_distribution.main.domain_name
    zone_id                = aws_cloudfront_distribution.main.hosted_zone_id
    evaluate_target_health = false
  }
}

# ============================================================================
# Data Sources
# ============================================================================

data "aws_s3_bucket" "frontend" {
  bucket = var.frontend_bucket_id
}
