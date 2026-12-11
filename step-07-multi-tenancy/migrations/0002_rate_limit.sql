-- Counts of recent requests per address and path, shared by every Worker
-- instance (see rateLimit in src/auth.ts). Written by `npm run auth:generate`.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
