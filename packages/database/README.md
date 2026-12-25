# @flowforge/database

Server-only PostgreSQL persistence layer built with Prisma ORM 7.10.1 and `@prisma/adapter-pg`.

## Phase 2 Foundation Entities

- `User` (`users`)
- `Session` (`sessions`)
- `Workspace` (`workspaces`)
- `Membership` (`memberships`) with unique `(workspace_id, user_id)` constraint

## Development Seed Security

- `prisma/seed.ts` fails closed unless `NODE_ENV` is `development` or `test` (`assertDevSeedAllowed()`).
- Seeded owner account uses `UNUSABLE_PASSWORD_HASH_SENTINEL` (`!LOCKED_DEV_SEED_NON_AUTHENTICABLE_ACCOUNT!`), which is not a valid Argon2id PHC hash and has no default password.
- Phase 3 authentication must reject any stored hash not matching `$argon2id$` before calling password verification. Production deployments must never run `pnpm db:seed`.

Authentication logic (Argon2id hashing, opaque session issuance, cookies, CSRF) is planned for Phase 3.
Must never be imported by `apps/web`.
