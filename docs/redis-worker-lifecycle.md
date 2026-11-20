# Redis worker lifecycle

`WORKER_ROLE` controls which process owns background consumers:

- `api`: HTTP, Socket.IO, rate limiting, and queue producers only.
- `worker`: AI and PPT consumers; app-build remains separately host-gated.
- `all`: both API and embedded consumers for a single-process development setup.

The PM2 profile uses `WORKER_ROLE=api`. Run exactly one `npm run start:worker:ai`
process per Redis queue namespace when workers are external. The embedded platform
runtime is always API-only: it inherits the platform database and queue names but
never starts consumers. This prevents a child `dist/server.js` from becoming a
second AI/PPT worker or app-build worker.

The platform realm uses the `platform` AI queue namespace. Run one explicit AI/PPT
worker for each realm that needs processing; never run two workers against the
same namespace.

Each process owns three general Redis clients (Socket.IO publisher/subscriber
and cache/rate-limit client). BullMQ owns one shared producer connection plus one blocking connection per
active worker. Shutdown closes workers, queues, and the BullMQ connection
before the general Redis clients. The mobile app-build worker is disabled in the
embedded runtime and must be run through its dedicated entry point when needed.
