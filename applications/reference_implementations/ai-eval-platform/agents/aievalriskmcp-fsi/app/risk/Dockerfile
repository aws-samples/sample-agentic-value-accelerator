# Risk MCP tool server image. Base pinned to the exact patch used across the
# platform (matches the eval runner) so builds are reproducible.
# AgentCore builds/pushes this image to ECR during `agentcore deploy`.
FROM public.ecr.aws/docker/library/python:3.13.14-slim

WORKDIR /app

# System deps (gcc for any wheels that need compiling)
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# Python deps (exact versions pinned in pyproject.toml)
COPY pyproject.toml .
RUN pip install --no-cache-dir -e .

# App code
COPY . .

# Run unprivileged. Nothing is written to /app at runtime, so /app stays owned
# by root and read-only to this user. PYTHONDONTWRITEBYTECODE stops Python
# trying to write __pycache__ into /app.
RUN useradd --create-home --uid 10001 appuser
USER 10001
ENV HOME=/home/appuser \
    PYTHONDONTWRITEBYTECODE=1

# MCP server entrypoint (streamable-http on 0.0.0.0)
CMD ["python", "main.py"]
