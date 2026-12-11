# Sales Recommend UI — Multi-stage Docker build
# Next.js 16 on ECS Fargate

FROM public.ecr.aws/docker/library/node:22-alpine AS patched-base

# Apply all available Alpine security updates and fail closed if the package
# repositories cannot provide the minimum versions required by the advisories.
RUN apk upgrade --no-cache \
    && apk add --no-cache \
        'openssl>=3.5.9-r1' \
        'libssl3>=3.5.9-r1' \
        'libcrypto3>=3.5.9-r1' \
        'zlib>=1.4-r0'

FROM patched-base AS builder

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

COPY . .
RUN npm run build

FROM patched-base AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Copy built output and production deps
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

# public/ is optional — copy only if it exists
RUN mkdir -p ./public
COPY --from=builder /app/public* ./public/

EXPOSE 3000

CMD ["node", "server.js"]
