# Routing orchestrator image. Base pinned to the same patch used across the
# platform so builds are reproducible.
# AgentCore builds/pushes this image to ECR during `agentcore deploy`.
FROM public.ecr.aws/docker/library/python:3.13.14-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

COPY pyproject.toml .
RUN pip install --no-cache-dir -e .

COPY . .

# Run unprivileged. Nothing is written to /app at runtime (reports and temp
# files go to /tmp), so /app stays owned by root and read-only to this user.
# PYTHONDONTWRITEBYTECODE stops Python trying to write __pycache__ into /app.
RUN useradd --create-home --uid 10001 appuser
USER 10001
ENV HOME=/home/appuser \
    PYTHONDONTWRITEBYTECODE=1

CMD ["python", "main.py"]
