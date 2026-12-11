###############################################################################
# ECR Module — Container Registry for the UI image only.
# The agent uses AgentCore direct CODE deployment (S3 zip), not a container,
# so it has no ECR repository.
###############################################################################

resource "aws_ecr_repository" "ui" {
  name                 = "${var.project}-ui"
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = {
    Name    = "${var.project}-ui"
    Project = var.project
  }
}

# Lifecycle policy — remove superseded mutable-tag images promptly while keeping
# the last five uniquely tagged, digest-pinned builds available for rollback.
resource "aws_ecr_lifecycle_policy" "ui" {
  repository = aws_ecr_repository.ui.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire untagged superseded images after one day"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 1
        }
        action = {
          type = "expire"
        }
      },
      {
        # A tagStatus=any rule must have the highest rulePriority value.
        rulePriority = 2
        description  = "Keep only the last 5 images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 5
        }
        action = {
          type = "expire"
        }
      }
    ]
  })
}
