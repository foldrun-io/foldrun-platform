// The tables, as code.
//
// Drizzle's schema is the one description of what Postgres holds. Every
// query in the platform is typed against it, and `drizzle-kit generate`
// turns a change here into the next migration file — so a column added in
// this file cannot be forgotten in a CREATE TABLE somewhere else, and a
// query cannot name a column that does not exist.
//
// Every table here is a RECORD, not a document (docs/paas-adr.md): runs'
// money, jobs, identity and audit — the things that need transactions,
// indexes and concurrent writers. Workspaces, agents and flows stay files.
//
// The column names are the database's (snake_case); the TypeScript names
// are ours. Comments on the columns are the reasons, kept from the SQL
// they replaced, because a reason lost is a decision re-argued.

import { sql } from "drizzle-orm";
import { bigint, bigserial, boolean, check, customType, doublePrecision, index, integer, jsonb, numeric, pgSequence, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core";

const now = () => sql`now()`;

/** Sessions are rows so they can be REVOKED. As signed statements they
 *  could not be: a stolen cookie stayed valid until it expired. */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    tenant: text("tenant").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().default(now()),
    /** What the person would recognise when deciding which to end. Never a
     *  raw IP beyond this: it is a security surface, not analytics. */
    userAgent: text("user_agent"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** The stay in the account this session was made in (people.ts,
     *  FOL-464): null is the account the person signed up into. A session
     *  is good only while that same stay lasts. */
    membershipId: text("membership_id"),
    /** Which surface the session was made for (27 Oct 2026): null is the
     *  customer app; "admin" is the operator console, and only those are
     *  accepted there — a customer session copied across is refused. */
    audience: text("audience"),
    /** When the second factor was completed for this session; null when the
     *  sign-in did not ask for one. The console requires it. */
    mfaAt: timestamp("mfa_at", { withTimezone: true }),
    /** How the person proved who they were: "password" or "email-code"
     *  (FOL-185). Null on a session from before it was recorded, which was
     *  a password. Shown in Profile → Sessions. */
    method: text("method"),
  },
  (t) => [
    index("sessions_user_idx").on(t.userId).where(sql`${t.revokedAt} IS NULL`),
    index("sessions_expiry_idx").on(t.expiresAt),
  ],
);

/** Who did what. The runs directory records what agents did; this records
 *  what PEOPLE did — the half an auditor asks for. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp("at", { withTimezone: true }).notNull().default(now()),
    tenant: text("tenant"),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    subject: text("subject"),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [index("audit_tenant_at_idx").on(t.tenant, t.at.desc())],
);

/** Money. Append-only, with a balance the database can compute under a
 *  transaction — which is what assertFunds needs and what summing a file
 *  it just read cannot promise. */
export const ledger = pgTable(
  "ledger",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    tenant: text("tenant").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** When the row was written, by the database's own clock at the insert
     *  (clock_timestamp(), not the transaction's start): a line's statement
     *  date (`at`) may be set before it waited for the ledger lock, this is
     *  when it landed (FOL-713: a renewal's deadline counts what had landed
     *  by then). Read-only; rows from before the column carry its addition. */
    landedAt: timestamp("landed_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    kind: text("kind").notNull(),
    /** numeric, never float: a balance is the one number nobody accepts
     *  "close enough" on. Comes back as a string; Number() happens once, in
     *  the row mapper. */
    usd: numeric("usd", { precision: 14, scale: 6 }).notNull(),
    cost: numeric("cost", { precision: 14, scale: 6 }),
    workspace: text("workspace"),
    runId: text("run_id"),
    note: text("note"),
    meter: jsonb("meter"),
    /** The once-only handle: `run:<id>`, `accrual:base-fee:<day>`,
     *  `pod:<kind>:<name>:<from>`, `grant:<marker>` — whatever makes two
     *  writes of the same fact the same row. Rows from before the column
     *  carry a key derived from (kind, at, run_id, note) by the migration,
     *  the same derivation the backfill uses, so the file history imports
     *  once however many times a worker boots. */
    key: text("key"),
    /** The charge in the customer's two halves; NULL on lines from before
     *  the split existed. */
    split: jsonb("split"),
    /** The flow this run was, so "what does this desk cost" survives the
     *  run record being pruned. */
    flow: text("flow"),
    /** The charge split across the agents that did the work. */
    agents: jsonb("agents"),
    /** The legs this account does not pay, as the reason for a zero. */
    waived: jsonb("waived"),
    /** On a grant: how much of it rolled over from the last cycle. */
    carriedUsd: numeric("carried_usd", { precision: 14, scale: 6 }),
    /** Why the line exists, finer than `kind` — a refund and a goodwill
     *  credit are both adjustments. NULL on rows from before the column;
     *  `entryReason` derives those from the key and the note. */
    reason: text("reason"),
    /** The operator-settings version the run's prices were read at (its
     *  run-start snapshot, settings.ts); NULL on lines priced before
     *  snapshots, or at no snapshot. */
    pricingVersion: bigint("pricing_version", { mode: "number" }),
    /** New spendable credits use bought. Legacy allocations remain readable. */
    bucket: text("bucket"),
    /** FOL-595: the member who pays for this line — their user id (never an
     *  email). NULL: unattributed (automation, a key not minted for a
     *  person, a line with no member such as a top-up, rows from before). */
    payer: text("payer"),
    /** Historical allocation and balance snapshot, retained for replay. */
    draw: jsonb("draw"),
    pots: jsonb("pots"),
    /** FOL-713 B3b-3: on a run's final line, what the whole run was charged
     *  (this line and the step lines a boundary booked); NULL elsewhere and
     *  on lines from before. */
    runTotalUsd: numeric("run_total_usd", { precision: 14, scale: 6 }),
    /** FOL-713 B3b-3: on a run's final line, its step executions. */
    executions: integer("executions"),
    receipt: jsonb("receipt").$type<Record<string, unknown>>(),
  },
  (t) => [
    check("ledger_kind_check", sql`${t.kind} IN ('topup','run','adjustment','grant','expire')`),
    // A run is charged ONCE, and the database is what says so: the file
    // marker is a fast path, but across worker pods only a unique index
    // can refuse the second charge. Partial, because every other kind of
    // line has no run — and the old key, which included `at`, let two
    // settles a millisecond apart both land.
    uniqueIndex("ledger_run_once_idx").on(t.tenant, t.runId).where(sql`${t.kind} = 'run'`),
    // Every other once-only fact — an accrual for a day, a pod session, a
    // grant for an invoice — is keyed by name, so the base fee and the
    // storage line for one sweep (same `now`, no run) are two rows, not a
    // conflict that ate the second.
    uniqueIndex("ledger_key_idx").on(t.tenant, t.key).where(sql`${t.key} IS NOT NULL`),
    index("ledger_tenant_at_idx").on(t.tenant, t.at.desc()),
  ],
);

/** The queue, in the same database as the records a claim writes, so
 *  claiming a job and marking its run can be one transaction. */
export const queue = pgTable(
  "queue",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    /** One job per run, enforced rather than hoped for. Named as Postgres
     *  named it when the SQL created it, so drizzle-kit never proposes a
     *  rename of a constraint that already exists. */
    runId: text("run_id").notNull(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    modelOverride: text("model_override"),
    tags: jsonb("tags").notNull().default(sql`'[]'::jsonb`),
    /** A wait: parks in the queue rather than in a process. */
    notBefore: timestamp("not_before", { withTimezone: true }),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true }).notNull().default(now()),
    /** Position within this ACCOUNT's pending jobs, assigned at insert.
     *  Ordering by (seq, enqueued_at) is round-robin across accounts without
     *  a window function, which FOR UPDATE forbids. */
    seq: bigint("seq", { mode: "number" }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    claimedBy: text("claimed_by"),
    /** The account's own parallelism cap; NULL lets the install's default apply. */
    accountCap: integer("account_cap"),
    /** Lane: account priority + flow priority (high 10, low -10). Orders
     *  jobs among accounts whose shares are equal, and an account's own. */
    priority: integer("priority").notNull().default(0),
    /** The account's share of the fleet when it is contended: high 3,
     *  normal 2, low 1 (wallet.ts accountWeight). The claim serves the
     *  account with the fewest claimed jobs per unit of weight first; NULL
     *  — a job queued by a release before 17 Oct 2026 — is normal. */
    accountWeight: integer("account_weight"),
    /** A resume was asked for while a worker held the claim — an approval
     *  landing as the run parked. Releasing the claim then puts the job
     *  back instead of deleting it. */
    resumeRequested: boolean("resume_requested").notNull().default(false),
    /** What this claim's worker is collecting right now: a key for each step
     *  whose files are coming out of its sandbox, "storage" for the run's save. */
    collecting: jsonb("collecting").notNull().default(sql`'[]'::jsonb`),
    /** key → workers that died in a row while collecting it, until it is safe.
     *  One at COLLECT_DEATHS_MAX fails the run instead of taking down another. */
    collectDeaths: jsonb("collect_deaths").notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    unique("queue_run_id_key").on(t.runId),
    index("queue_ready_idx").on(t.seq, t.enqueuedAt).where(sql`${t.claimedAt} IS NULL`),
    index("queue_claimed_idx").on(t.claimedAt).where(sql`${t.claimedAt} IS NOT NULL`),
    index("queue_tenant_claimed_idx").on(t.tenant).where(sql`${t.claimedAt} IS NOT NULL`),
    index("queue_ready_prio_idx").on(t.priority.desc(), t.seq, t.enqueuedAt).where(sql`${t.claimedAt} IS NULL`),
  ],
);

/** A run's expected share of its account's money and caps, held from the
 *  moment it is admitted until it settles. The caps and the funds gate were
 *  read-then-admit: ten webhook runs in one second all read $4.99 against
 *  a $5/day cap and all passed. A reservation is what the next admission
 *  reads, and it is taken in the same transaction as the check, under a
 *  per-tenant lock, so two workers cannot both admit past the line. Keyed
 *  by its own id because the run id is minted after the gate; bound to the
 *  run once the record exists, released when the run's charge lands. */
export const reservations = pgTable(
  "reservations",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    flow: text("flow"),
    runId: text("run_id"),
    usd: numeric("usd", { precision: 14, scale: 6 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    /** FOL-595: the member the run is admitted for (a user id); NULL for
     *  unattributed work. Recorded only, nothing reads it yet. */
    payer: text("payer"),
  },
  (t) => [
    uniqueIndex("reservations_run_idx").on(t.runId).where(sql`${t.runId} IS NOT NULL`),
    index("reservations_tenant_idx").on(t.tenant),
  ],
);

/** Envelope encryption: one data key per account, wrapped by the install
 *  key. The wrapped key lives here while the secrets it opens live on the
 *  data volume; a stolen backup of either half is not a compromise. */
export const tenantKeys = pgTable("tenant_keys", {
  tenant: text("tenant").primaryKey(),
  /** The account's data key, wrapped by the root-key provider named in its
   *  prefix: `env:` (AES-256-GCM under FOLDRUN_SECRET_KEY) or `kms:` (a KMS
   *  ciphertext bound to the account by its encryption context). */
  wrapped: text("wrapped").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  rotatedAt: timestamp("rotated_at", { withTimezone: true }),
});

/** Each team's home brand (CloudAgent plan, owner LOCK 4 Dec 2026;
 *  foldrun-infra docs/cloudagent-koder-plan.md): the site it signed up on.
 *  Only a team that is not foldrun's has a row: no row is foldrun, which
 *  every team made before this table is. Written once, when the team is
 *  made (team-brand.ts); it sets the brand of the team's mail and links. */
export const teamBrands = pgTable("team_brands", {
  tenant: text("tenant").primaryKey(),
  /** "cloudagent" (a "foldrun" row is never written; one would read the same). */
  brand: text("brand").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
});

/** Sign-up seats (FOL-534, owner 8 Dec 2026): how many more new teams a
 *  brand's sign-up admits through the free or paid door. No row: no limit.
 *  A sign-up takes one inside the users transaction (signup-seats.ts). */
export const signupSeats = pgTable("signup_seats", {
  brand: text("brand").primaryKey(),
  seatsLeft: integer("seats_left").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  updatedBy: text("updated_by"),
});

/** The month a brand's sign-up seats were last refilled to its monthly capacity (FOL-770):
 *  "YYYY-MM", UTC. One conditional write per month decides who refills (signup-capacity.ts). */
export const signupRefill = pgTable("signup_refill", {
  brand: text("brand").primaryKey(),
  month: text("month").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** The sign-up waiting list (FOL-534): one row per brand and address, oldest
 *  first. status: waiting | invited | joined | expired | removed. */
export const signupWaitlist = pgTable(
  "signup_waitlist",
  {
    id: text("id").primaryKey(),
    brand: text("brand").notNull(),
    email: text("email").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    status: text("status").notNull().default("waiting"),
    invitedAt: timestamp("invited_at", { withTimezone: true }),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    /** The language its mail is written in: the sign-up page's when it joined (en | fa). */
    locale: text("locale").notNull().default("en"),
    /** Where the person joined the waiting list from (owner, 26 Dec 2026): the
     *  full client IP (Cloudflare's CF-Connecting-IP, behind our edge) and the
     *  two-letter country (CF-IPCountry). Operator-only. NULL on rows from
     *  before this, or when the edge gave no value. */
    ip: text("ip"),
    country: text("country"),
  },
  (t) => [uniqueIndex("signup_waitlist_brand_email_idx").on(t.brand, t.email), index("signup_waitlist_brand_created_idx").on(t.brand, t.createdAt)],
);

/** A person's sign-in with GitHub or GitLab (FOL-539, FOL-767): the
 *  provider's own id for them, so a later change of address at the provider
 *  still finds them. Written only once the person proved their address here
 *  (a sign-up through the provider, or one emailed code in the same browser
 *  for an address that already had a login). No provider token is kept. */
export const signInIdentities = pgTable(
  "sign_in_identities",
  {
    /** "github", or "gitlab:<host>" (each GitLab its own namespace of ids). */
    provider: text("provider").notNull(),
    /** The provider's id for the person (never their login name, which moves). */
    subject: text("subject").notNull(),
    userId: text("user_id").notNull(),
    /** Their login name at the provider when linked, for the person's own pages. */
    login: text("login"),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] }), index("sign_in_identities_user_idx").on(t.userId)],
);

/** A person's passkeys (FOL-766; WebAuthn, discoverable). The credential id
 *  is unique across the install: one authenticator answers for one person. */
export const passkeys = pgTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    /** base64url, as the browser hands it over. */
    credentialId: text("credential_id").notNull(),
    /** COSE public key, base64url. */
    publicKey: text("public_key").notNull(),
    /** The signature counter; it only moves forward (0 = the authenticator keeps none). */
    counter: bigint("counter", { mode: "number" }).notNull().default(0),
    transports: jsonb("transports").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** The relying party (the dashboard's host) it was made for. */
    rpId: text("rp_id").notNull(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("passkeys_credential_idx").on(t.credentialId), index("passkeys_user_idx").on(t.userId)],
);

/** One WebAuthn challenge, used once, for five minutes (FOL-766). */
export const passkeyChallenges = pgTable("passkey_challenges", {
  id: text("id").primaryKey(),
  challenge: text("challenge").notNull(),
  /** "register" or "signin". */
  purpose: text("purpose").notNull(),
  /** register: whose. */
  userId: text("user_id"),
  /** register: the session that asked; signin: a hash of the browser's own cookie. */
  binding: text("binding").notNull(),
  rpId: text("rp_id").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});
/** A team's connection to GitHub or GitLab, for its repositories (FOL-767,
 *  repo-connections.ts). GitHub: the brand's App installed on an account;
 *  one installation belongs to one team (the partial unique index). GitLab:
 *  the brand's application authorised by a member; its rotating token pair
 *  sealed here, refreshed under this row's lock. */
export const repoConnections = pgTable(
  "repo_connections",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** github | gitlab */
    provider: text("provider").notNull(),
    /** foldrun | cloudagent: whose App or application it went through. */
    brand: text("brand").notNull(),
    /** github.com, or the GitLab's host. */
    host: text("host").notNull(),
    /** GitHub: the installation id. GitLab: the person's id there. */
    externalId: text("external_id").notNull(),
    account: text("account"),
    accountType: text("account_type"),
    createdBy: text("created_by").notNull(),
    /** GitLab's token pair, sealed (team key, else install key; bound to tenant and id). Null for GitHub. */
    sealed: text("sealed"),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    index("repo_connections_tenant_idx").on(t.tenant),
    uniqueIndex("repo_connections_github_installation_idx").on(t.brand, t.externalId).where(sql`${t.provider} = 'github'`),
    uniqueIndex("repo_connections_gitlab_user_idx").on(t.tenant, t.brand, t.host, t.externalId).where(sql`${t.provider} = 'gitlab'`),
  ],
);

/** Each GitHub / GitLab webhook delivery, once (FOL-767): a replay of a key
 *  already here is ignored. What it said is kept for deploy on push (FOL-56). */
export const repoDeliveries = pgTable(
  "repo_deliveries",
  {
    /** <provider>:<brand>:<the provider's delivery id> */
    key: text("key").primaryKey(),
    fingerprint: text("fingerprint"),
    tenant: text("tenant"),
    connectionId: text("connection_id"),
    event: text("event").notNull(),
    action: text("action"),
    repo: text("repo"),
    ref: text("ref"),
    sha: text("sha"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [uniqueIndex("repo_deliveries_fingerprint_idx").on(t.fingerprint).where(sql`${t.fingerprint} IS NOT NULL`), index("repo_deliveries_received_idx").on(t.receivedAt), index("repo_deliveries_tenant_idx").on(t.tenant, t.receivedAt)],
);

/** People. Email is unique per install (one person, one sign-in); an
 *  invite to a second account is a membership, not a second person. */
export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    tenant: text("tenant").notNull(),
    salt: text("salt").notNull(),
    hash: text("hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    timezone: text("timezone"),
    owner: boolean("owner").notNull().default(false),
    role: text("role"),
    /** NULL means every workspace in the account; a JSON array narrows it. */
    workspaces: jsonb("workspaces"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
    /** A verified address is what makes a reset link safe to send. */
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    /** Sealed with the install key before it lands here. */
    mfaSecret: text("mfa_secret"),
    /** sha256 hex of each unused backup code, stored hashed like passwords. */
    mfaBackup: jsonb("mfa_backup"),
    mfaEnabledAt: timestamp("mfa_enabled_at", { withTimezone: true }),
    /** A person's own small settings — the onboarding card dismissed, and
     *  the like. A JSON object; NULL means every default. */
    prefs: jsonb("prefs"),
    /** The door the account came in by (7 Nov 2026, signup.ts Admission):
     *  bootstrap, free, paid, invite or operator. NULL on people from before
     *  it was recorded. What the account is owed later — the trial credit —
     *  is read from this, never from the switches on the day it is asked. */
    admission: text("admission"),
    /** The id of their stay in `tenant` (people.ts, FOL-464). NULL: the
     *  account they signed up into and never left. Set when an account they
     *  joined later became their first. */
    membershipId: text("membership_id"),
    /** How many times the login opened another account: a reset link is good
     *  only at the count it was mailed at. */
    recoveryGen: integer("recovery_gen").notNull().default(0),
    /** How they want to be addressed (FOL-469): two halves, either may be
     *  NULL — a person who never filled them in is shown by email. They were
     *  on the web's record from the start and in no column, so a person's
     *  name was lost on every write while the people lived in this table. */
    firstName: text("first_name"),
    lastName: text("last_name"),
    /** Wrong emailed sign-in codes in a row, across codes, and until when
     *  code sign-in is locked after too many (FOL-185). Only the sign-in code
     *  module writes them, under a lock on this row; a right code clears
     *  both. The password path never reads them. `codeFailedAt` is when the
     *  last wrong one was counted: a run older than the module's window is
     *  started again from zero (null on a row from before the column). */
    codeFailedRun: integer("code_failed_run").notNull().default(0),
    codeFailedAt: timestamp("code_failed_at", { withTimezone: true }),
    codeLockedUntil: timestamp("code_locked_until", { withTimezone: true }),
    /** Their mobile number, E.164 (`+98912…`, `+1415…`), set only once an SMS
     *  code sent to it was typed back (FOL-531): a number here is proved and
     *  signs in. One number belongs to one person (the unique index). Written
     *  only by the dashboard's phone module, never by a whole-row upsert
     *  (users-db.ts upsertUserDb names its columns), and cleared by a
     *  password reset, as passkeys are. */
    phone: text("phone"),
    phoneVerifiedAt: timestamp("phone_verified_at", { withTimezone: true }),
    /** Their national ID number, asked at a sign-up on CloudAgent only (owner,
     *  31 Dec 2026): sealed under the install key and bound to this row
     *  (dashboard server/national-id.ts), with its last four digits to show.
     *  Its check digit was right; nobody proved it is theirs. Never logged,
     *  never returned whole. NULL for everyone else. */
    nationalIdSealed: text("national_id_sealed"),
    nationalIdLast4: text("national_id_last4"),
    /** Where the account was created from, and where it last signed in from
     *  (owner, 26 Dec 2026): the full client IP (Cloudflare's CF-Connecting-IP,
     *  trusted only behind our edge) and the two-letter country (CF-IPCountry).
     *  The signup pair is kept for the account's life; the last-login pair is
     *  overwritten on every sign-in, so only the most recent login is kept.
     *  Operator-only, shown in the console; never on a customer surface. NULL
     *  on rows from before this, or when the edge gave no value. */
    signupIp: text("signup_ip"),
    signupCountry: text("signup_country"),
    lastLoginIp: text("last_login_ip"),
    lastLoginCountry: text("last_login_country"),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("users_email_idx").on(sql`lower(${t.email})`), index("users_tenant_idx").on(t.tenant), uniqueIndex("users_phone_idx").on(t.phone)],
);

/** The one row that says the boot import of users.json has been decided
 *  (FOL-469): written in the import's own transaction, after it ran or after
 *  it found people already here. Once it is there the file is never read
 *  again, so a table emptied on purpose (every account deleted) is not
 *  filled from an old file at the next boot. */
export const peopleImported = pgTable("people_imported", {
  id: text("id").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().default(now()),
});

/** A person in an account other than their first (FOL-464, 28 Nov 2026).
 *  `users` stays one row per person, with their first account on it; every
 *  further account they join is a row here. What the row holds is what the
 *  person's own row holds for the first account: role, workspaces, owner.
 *  A person is in an account once: the key is both. */
export const memberships = pgTable(
  "memberships",
  {
    /** This stay's own id, random: what sessions and connected apps are bound to. */
    id: text("id").notNull(),
    userId: text("user_id").notNull(),
    tenant: text("tenant").notNull(),
    role: text("role"),
    /** NULL means every workspace in the account; a JSON array narrows it. */
    workspaces: jsonb("workspaces"),
    owner: boolean("owner").notNull().default(false),
    /** When they joined this account. */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.userId, t.tenant] }), index("memberships_tenant_idx").on(t.tenant)],
);

/** A team invite (29 Oct 2026). The link carries only its id, expiry and a
 *  MAC; the row holds what it grants — role, workspaces, the address it is
 *  for — and its life: accepted once (`used_at`, by one UPDATE … WHERE
 *  used_at IS NULL in the transaction that creates the member), or revoked.
 *  Before this an invite was a signed statement stored nowhere, so it could
 *  be used any number of times and nobody could take it back. */
export const invites = pgTable(
  "invites",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    role: text("role").notNull(),
    /** NULL means every workspace in the account; a JSON array narrows it. */
    workspaces: jsonb("workspaces"),
    /** The one address that may accept it; NULL for a link anyone may use, once. */
    email: text("email"),
    /** The member who made it (user id) — their standing is checked again
     *  when it is accepted. The email is for the list, not for the check. */
    createdBy: text("created_by").notNull(),
    createdByEmail: text("created_by_email").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    usedBy: text("used_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    revokeReason: text("revoke_reason"),
    /** When its maker was told it ran out unused (FOL-464): once. */
    noticedAt: timestamp("noticed_at", { withTimezone: true }),
  },
  (t) => [
    index("invites_pending_expires_idx").on(t.tenant, t.expiresAt).where(sql`${t.usedAt} IS NULL AND ${t.revokedAt} IS NULL`),
    index("invites_pending_email_idx").on(t.tenant, sql`lower(${t.email})`).where(sql`${t.usedAt} IS NULL AND ${t.revokedAt} IS NULL`),
    index("invites_pending_creator_idx").on(t.tenant, t.createdBy).where(sql`${t.usedAt} IS NULL AND ${t.revokedAt} IS NULL`),
  ],
);

// console_operators, console_sessions and console_settings (migration 0026)
// and support_views (0013) are the hosted operator console's tables, wallets
// (0007) and stripe_events (0011) hosted billing's: their definitions live in
// foldrun-admin (platform/src/schema-console.ts, schema-billing.ts) since
// 30 Oct 2026, and migrations 0028 and 0030 record the hand-over. The tables
// stay where those migrations made them — migrations only expand — but this
// schema, and so every migration drizzle-kit writes from it, no longer
// describes them; foldrun-admin changes them through its own chain
// (drizzle-hosted/, applied after this one — src/db.ts migrate()). Those six
// names are taken: do not reuse them here (tests/schema-ownership.test.ts).

/** Which migrations have run, by file name. The runner's own table; here so
 *  drizzle-kit does not try to drop it as unknown. */
/** A `foldrun login` request, from the terminal asking to the key being
 *  collected: ten minutes at most. It was a file every web pod rewrote whole;
 *  as rows, the key is handed over by one DELETE … RETURNING, so two polls
 *  can never both collect it. `grant` holds the minted key encrypted. */
export const cliLogins = pgTable(
  "cli_logins",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull(),
    hostname: text("hostname").notNull(),
    /** Where the request came from, coarsely (an IPv4 /24 or IPv6 /48), and
     *  its country when the edge says — shown on the approval page (0031). */
    requestedFrom: text("requested_from"),
    requestedCountry: text("requested_country"),
    status: text("status").notNull(),
    grant: jsonb("grant"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("cli_logins_code_idx").on(t.code), index("cli_logins_expiry_idx").on(t.expiresAt)],
);

/** An emailed sign-in code in flight (FOL-185): one live row per browser that
 *  asked, at most eight per person. `digest` is an HMAC under the install key
 *  over the person, the browser's challenge and the code, so a copy of this
 *  table holds nothing a search over a million codes could open. `binding` is
 *  the sha256 of the challenge cookie, so a guess from another browser is not
 *  a guess at this code. `sent` is false until the mail was accepted; a code
 *  that was never sent is no code. A spent or expired row stays for 30 s so
 *  its resend throttle holds, then the sweep takes it. */
export const loginCodes = pgTable(
  "login_codes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    binding: text("binding").notNull(),
    digest: text("digest").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    wrong: integer("wrong").notNull().default(0),
    sent: boolean("sent").notNull().default(false),
  },
  (t) => [uniqueIndex("login_codes_user_binding_idx").on(t.userId, t.binding), index("login_codes_expiry_idx").on(t.expiresAt)],
);

/** A code sent to prove an address or a number before it is anyone's
 *  (FOL-531): a sign-up's emailed code and SMS code, or the SMS code that
 *  adds a number to a signed-in person. Kept only as HMACs, as login_codes
 *  are; `binding` is the sha256 of the browser's challenge cookie (sign-up)
 *  or of the person's id (a number being added), so one browser or person
 *  holds one pending row per purpose. `sent` is false until every message
 *  was accepted: a code never sent is no code. */
export const contactCodes = pgTable(
  "contact_codes",
  {
    id: text("id").primaryKey(),
    /** "signup" or "phone". */
    purpose: text("purpose").notNull(),
    binding: text("binding").notNull(),
    /** phone: whose number it will be. */
    userId: text("user_id"),
    /** signup: the address the emailed code went to. */
    email: text("email"),
    /** E.164; null on a sign-up where this host sends no SMS. */
    phone: text("phone"),
    emailDigest: text("email_digest"),
    phoneDigest: text("phone_digest"),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    wrong: integer("wrong").notNull().default(0),
    sent: boolean("sent").notNull().default(false),
  },
  (t) => [uniqueIndex("contact_codes_purpose_binding_idx").on(t.purpose, t.binding), index("contact_codes_expiry_idx").on(t.expiresAt)],
);

/** An OAuth consent between "Connect" and the provider's callback. The
 *  client secret inside `payload` is encrypted; the row is taken once, by
 *  DELETE … RETURNING, before any network call. */
export const oauthPending = pgTable(
  "oauth_pending",
  {
    nonce: text("nonce").primaryKey(),
    tenant: text("tenant").notNull(),
    payload: jsonb("payload").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("oauth_pending_expiry_idx").on(t.expiresAt)],
);

/** Does each credential still work? The last use, what the other end said,
 *  consecutive refusals and the last acceptance — never the value. It was
 *  secret-health.json, rewritten whole by every pod (last writer won); each
 *  use is now one upsert whose counters are computed by the database. */
export const secretHealth = pgTable(
  "secret_health",
  {
    tenant: text("tenant").notNull(),
    key: text("key").notNull(),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull(),
    host: text("host").notNull(),
    status: integer("status"),
    outcome: text("outcome").notNull(),
    refusals: integer("refusals").notNull().default(0),
    lastAccepted: timestamp("last_accepted", { withTimezone: true }),
  },
  (t) => [uniqueIndex("secret_health_pk").on(t.tenant, t.key)],
);

/** Service accounts (In/Out S2, FOL-787): a project's own identity for a
 *  partner's keys, so they do not end with the person who made them. Today a
 *  service account owns A2A keys only (the key's `a2a` grant names it as
 *  `serviceAccount`). A disabled account's keys are revoked with it and never
 *  come back; a deleted one is kept as a tombstone so its keys and the audit
 *  trail still resolve, and its name is free again. */
export const serviceAccounts = pgTable(
  "service_accounts",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
    /** The person who made it, by id (immutable) and the address they had then. */
    createdById: text("created_by_id"),
    createdByEmail: text("created_by_email"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("service_accounts_name_idx").on(t.tenant, t.workspace, t.name).where(sql`${t.deletedAt} IS NULL`),
    index("service_accounts_ws_idx").on(t.tenant, t.workspace),
  ],
);

/** API keys. Only the SHA-256 of a key is stored, never the key. It was
 *  keys.json at the data root, rewritten whole on every create and revoke
 *  and read in full on every authenticated request; now a lookup by the
 *  hash's unique index. `workspaces` null means every workspace; `role`
 *  null is a key from before roles, read as admin. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    hash: text("hash").notNull(),
    prefix: text("prefix").notNull(),
    label: text("label").notNull(),
    tenant: text("tenant").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    createdBy: text("created_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** When an admin deleted it (17 Nov 2026): revoked at the same moment,
     *  and gone from every list. The row stays so a key's spend and the audit
     *  trail still name it; nothing reads a deleted key back. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    scope: jsonb("scope"),
    role: text("role"),
    workspaces: jsonb("workspaces"),
    /** When the key stops working; null never. Chosen at mint (30/90/365
     *  days or never), and shortened to the grace when it is rotated. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** When the key last authenticated, written at most once a minute. */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /** Where from, coarsely: an IPv4 /24 or an IPv6 /48, never the address. */
    lastIp: text("last_ip"),
    /** When the owner was told it expires within a week — so they are told once. */
    expiryWarnedAt: timestamp("expiry_warned_at", { withTimezone: true }),
    /** The id of the key that replaced this one when it was rotated; null
     *  until then. Set once: a key already replaced is not rotated again. */
    replacedBy: text("replaced_by"),
    /** How the key came to be: "cli-login" for a key `foldrun login` minted
     *  (FOL-71 — it lives 90 days and renews itself), null for one a person
     *  minted on Settings or with `foldrun keys create`. A label can be
     *  typed; this cannot, so it is what a self-rotation is allowed on. */
    origin: text("origin"),
    /** What the key is for, when not the API: "a2a" — an outside agent's
     *  key (1 Nov 2026). It opens the card and inbound RPC endpoint for
     *  the flows `a2a` names; every /v1 platform route refuses it. Null: an API key. */
    purpose: text("purpose"),
    /** An A2A key's grant: { workspace, flows, principal, maxTasks } —
     *  principal is the first key's id, kept across rotations, so a rotated
     *  key still owns the tasks the old one made. Null on every other key. */
    a2a: jsonb("a2a"),
    /** A gateway key's grant: { capUsd, dailyUsd } (10 Nov 2026) — a key a
     *  coding agent (Claude Code) sends to the gateway door, never to /api.
     *  `purpose` is "gateway"; null on every other key. */
    gateway: jsonb("gateway"),
    /** FOL-168: every run this key starts and every gateway call it makes
     *  must name an end customer — a partner's guard that none slips past its
     *  per-customer limits by leaving the id out. Null: not required. */
    requireCustomer: boolean("require_customer"),
  },
  (t) => [uniqueIndex("api_keys_hash_idx").on(t.hash), index("api_keys_tenant_idx").on(t.tenant)],
);

/** A per-account map of named records, one row per record: what an
 *  `<account>/<name>.json` file of `{ key: record }` was, minus the whole-file
 *  rewrite on every change. Records keep their JSON shape; the key is the
 *  map's key. */
export const keyedRecords = (name: string) =>
  pgTable(
    name,
    {
      tenant: text("tenant").notNull(),
      key: text("key").notNull(),
      record: jsonb("record").notNull(),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
    },
    (t) => [primaryKey({ columns: [t.tenant, t.key] })],
  );

/** Saved OAuth clients, by name. `client_secret` inside the record is
 *  encrypted under the account's key, as it was in oauth-clients.json. */
export const oauthClients = keyedRecords("oauth_clients");
/** One per oauth2 secret, keyed `<workspace|@account>/<NAME>`: which client
 *  connected it, when, and whether its refresh still works. */
export const oauthConnections = keyedRecords("oauth_connections");
/** The install's identity-token signing keys (oidc-issuer.ts), under the
 *  reserved tenant "@install": one row per key, the private key sealed. */
export const oidcKeys = keyedRecords("oidc_keys");
/** MCP over OAuth (1 Nov 2026, web server/mcp-oauth.ts): the AI apps that
 *  registered themselves (RFC 7591), under the reserved tenant "@install",
 *  keyed by client_id. */
export const mcpOauthClients = keyedRecords("mcp_oauth_clients");
/** One per connection a person approved — an AI app, an account, the access
 *  they chose — keyed by grant id under the account. Revoking one ends every
 *  token it issued. */
export const mcpOauthGrants = keyedRecords("mcp_oauth_grants");
/** Authorization codes, access tokens and refresh tokens, under "@install",
 *  keyed by the token's SHA-256 — never the token itself. */
export const mcpOauthTokens = keyedRecords("mcp_oauth_tokens");
export type KeyedRecordsTable = ReturnType<typeof keyedRecords>;

/** What the platform remembers about one customer flow, on the customer's
 *  behalf: when its cron last fired (so a restart does not replay it), what
 *  its watched URL last hashed to, when a trigger last started a run (the
 *  throttle's floor), the burst a debounce is holding, and when it was
 *  switched off by disable_after. The flow itself is a file in the
 *  workspace and stays one; this row is the platform's cursor on it. A
 *  `once` flow's key carries its instant: `<flow>@<at>`. */
export const flowState = pgTable(
  "flow_state",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    flow: text("flow").notNull(),
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    watchCheckedAt: timestamp("watch_checked_at", { withTimezone: true }),
    watchHash: text("watch_hash"),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    /** The debounced burst waiting to fire: { firesAt, body, tag, count }.
     *  Here and not in Redis because a burst lost is a customer's event
     *  lost, which is more than Redis is allowed to hold. */
    pending: jsonb("pending"),
    /** The burst taken to be started, apart from `pending` (FOL-730): a web
     *  pod from before FOL-686 rewrites `pending` whole when it folds an
     *  event in, and a taken burst kept inside it was lost with that write
     *  during a rolling deploy. No older pod knows this column. */
    firing: jsonb("firing"),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.flow] })],
);

/** "Already said this": the watchdog's memory of what it has warned about,
 *  so an alarm fires once per occurrence and not once per tick. `kind` is
 *  budget | sla | provider; `scope` is the workspace, the run id, or '' for
 *  the account; `payload` is whatever that kind keeps. */
export const notices = pgTable(
  "notices",
  {
    tenant: text("tenant").notNull(),
    kind: text("kind").notNull(),
    scope: text("scope").notNull(),
    payload: jsonb("payload").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.kind, t.scope] })],
);

/** A public link to one file a workspace produced. The token is the whole
 *  credential. Revocation is a column, never a delete, so a revoked token
 *  can never be re-issued to another file by chance. */
export const shares = pgTable(
  "shares",
  {
    token: text("token").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    path: text("path").notNull(),
    contentType: text("content_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdBy: text("created_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** storage/public/ links (FOL-782): the sha256 of the one version the
     *  secret check passed — the link serves that version and nothing else.
     *  On a withheld record (created_by `storage/public:withheld`), the
     *  version found holding a secret, so a later run cannot pass it. */
    checked: text("checked"),
  },
  (t) => [index("shares_workspace_idx").on(t.tenant, t.workspace)],
);

/** What the OPERATOR records about an account — plan, suspension,
 *  overdraft, waiver, notes. Not the customer's: it does not travel with an
 *  export and is not theirs to edit. The audit of each change is in
 *  audit_log, as `operator.*`, where it outlives the account. */
export const operatorAccounts = pgTable("operator_accounts", {
  tenant: text("tenant").primaryKey(),
  state: jsonb("state").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** One nightly backup, as the backup job recorded it once the archive was
 *  verified (foldrun-infra dev/backup.sh). The archive is the whole data
 *  volume plus the database, so `accounts` names every account it holds —
 *  what lets an account's Backups page list the snapshots it is in. */
export const backups = pgTable(
  "backups",
  {
    id: text("id").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    archive: text("archive").notNull(),
    bytes: bigint("bytes", { mode: "number" }),
    sha256: text("sha256"),
    files: integer("files"),
    runs: integer("runs"),
    /** What the archive holds: "files" (the data volume), "database" (a
     *  pg_dump), "keys" (the install env, sealed). */
    kinds: jsonb("kinds").notNull(),
    accounts: jsonb("accounts").notNull(),
    verified: boolean("verified").notNull().default(false),
    /** Where the off-box copy went ("r2"), or NULL when it stayed on the box. */
    offsite: text("offsite"),
    keepDays: integer("keep_days"),
    /** Sealed with age before it left the box: the archive (data volume and
     *  database dump), its manifest and the env all go to the operator's
     *  public key, so the off-box copy is unreadable without the private key,
     *  which is not on the server. FALSE for archives taken before that. */
    encrypted: boolean("encrypted").notNull().default(false),
    /** Which key it was sealed to: "sha256:" and the first 16 hex of the
     *  SHA-256 of the age recipient (a public key). NULL when not encrypted. */
    recipient: text("recipient"),
  },
  (t) => [index("backups_at_idx").on(t.at)],
);

/** A customer asking the operator to restore platform data (runs, state,
 *  storage, the database) from a backup — the part they cannot restore
 *  themselves. A record of the ask; the restore is an operator's job. */
export const restoreRequests = pgTable(
  "restore_requests",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace"),
    /** The point in time asked for, as the customer gave it. */
    target: text("target").notNull(),
    backupId: text("backup_id"),
    what: text("what").notNull(),
    note: text("note"),
    by: text("by").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().default(now()),
    status: text("status").notNull().default("requested"),
    notified: boolean("notified").notNull().default(false),
  },
  (t) => [index("restore_requests_tenant_idx").on(t.tenant, t.at)],
);

export const schemaMigrations = pgTable("schema_migrations", {
  name: text("name").primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().default(now()),
});

export type Session = typeof sessions.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type LedgerRow = typeof ledger.$inferSelect;
export type ReservationRow = typeof reservations.$inferSelect;
export type QueueRow = typeof queue.$inferSelect;
export type TenantKeyRow = typeof tenantKeys.$inferSelect;
export type UserDbRow = typeof users.$inferSelect;
export type InviteDbRow = typeof invites.$inferSelect;

/** The status page's memory: one row per component per five-minute sample,
 *  written by the scheduler's tick, kept ninety days. The bucket is the
 *  primary key, so a second writer in the same five minutes overwrites
 *  rather than double-counts. */
export const statusSamples = pgTable(
  "status_samples",
  {
    component: text("component").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    status: text("status").notNull(),
    detail: text("detail"),
  },
  (t) => [primaryKey({ columns: [t.component, t.at] }), index("status_samples_at_idx").on(t.at)],
);

/** What the operator tells customers: an incident with its updates, or a
 *  scheduled maintenance window. Updates are an append-only list on the
 *  row — a handful per incident, always read together. */
export const statusIncidents = pgTable(
  "status_incidents",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    impact: text("impact").notNull(),
    status: text("status").notNull(),
    components: jsonb("components").notNull().default(sql`'[]'::jsonb`),
    updates: jsonb("updates").notNull().default(sql`'[]'::jsonb`),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    createdBy: text("created_by").notNull(),
  },
  (t) => [index("status_incidents_starts_idx").on(t.startsAt.desc())],
);

/** One outbound notify: webhook — a run failed, a gate is waiting — and
 *  every attempt at delivering it. The id is the X-Foldrun-Delivery header,
 *  the same on every attempt and every redelivery, so a receiver dedupes on
 *  it. The body is kept as sent, so a redelivery is the same bytes; the URL
 *  is not — it is read from notify: at each attempt, and a Slack hook URL is
 *  a credential that has no business in a table. `attempt_log` is the list
 *  of attempts (status, duration, the first 500 characters of the answer,
 *  the error), at most a dozen per row. */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    event: text("event").notNull(),
    /** pending (an attempt is due) | delivered | failed (gave up) | skipped (the endpoint was switched off) */
    status: text("status").notNull(),
    body: text("body").notNull(),
    destination: text("destination"),
    attempts: integer("attempts").notNull().default(0),
    attemptLog: jsonb("attempt_log").notNull().default(sql`'[]'::jsonb`),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    /** When the next attempt is due; while one is in flight, the claim's expiry. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    index("webhook_deliveries_ws_idx").on(t.tenant, t.workspace, t.createdAt.desc()),
    index("webhook_deliveries_due_idx").on(t.nextAttemptAt),
  ],
);

/** The health of one workspace's notify: URL: when its current run of
 *  failures began, and whether it was switched off for lasting too long.
 *  Keyed to a hash of the URL as written, so changing the URL starts it
 *  fresh. */
export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    urlHash: text("url_hash").notNull(),
    failingSince: timestamp("failing_since", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledReason: text("disabled_reason"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace] })],
);

/** An account's webhook subscriptions (FOL-683, POST /v1/webhooks): where
 *  foldrun sends the events it names, for every workspace or the ones in
 *  `workspaces`. The signing secret is sealed with the account's key
 *  (core encryptValue), shown once when made or rotated; `secretHint` is its
 *  first characters, to tell two apart. The endpoint's health (failing,
 *  switched off) is kept in webhook_endpoints under `@sub/<id>`, as a
 *  workspace's notify: url is under the workspace's name. */
export const webhookSubscriptions = pgTable(
  "webhook_subscriptions",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    url: text("url").notNull(),
    /** Event names (core webhook-events.ts), `asking`, or `*`. */
    events: jsonb("events").notNull(),
    /** Workspace names; null: every workspace. */
    workspaces: jsonb("workspaces"),
    description: text("description"),
    /** core encryptValue's envelope, as JSON. */
    secret: jsonb("secret").notNull(),
    secretHint: text("secret_hint").notNull(),
    /** false: switched off by a person (PATCH enabled: false). */
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [index("webhook_subscriptions_tenant_idx").on(t.tenant, t.createdAt)],
);

/** One delivery to an account subscription: the same row as
 *  webhook_deliveries, in a table of its own, so a release from before
 *  subscriptions (a rollback) never retries one through a workspace's
 *  notify: url, nor lists it in a workspace's log. */
export const webhookSubscriptionDeliveries = pgTable(
  "webhook_subscription_deliveries",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** The workspace the event came from; '' for a test send. */
    workspace: text("workspace").notNull(),
    subscription: text("subscription").notNull(),
    event: text("event").notNull(),
    status: text("status").notNull(),
    body: text("body").notNull(),
    destination: text("destination"),
    attempts: integer("attempts").notNull().default(0),
    attemptLog: jsonb("attempt_log").notNull().default(sql`'[]'::jsonb`),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    index("webhook_sub_deliveries_sub_idx").on(t.tenant, t.subscription, t.createdAt.desc()),
    index("webhook_sub_deliveries_due_idx").on(t.nextAttemptAt),
  ],
);

/** What mail one address takes. A row is a choice someone made — in
 *  Profile → Notifications or by an unsubscribe link; no row is the
 *  default, which is on. `workspace` is '' for the whole account; a row for
 *  one workspace wins over it. Keyed by address rather than by user, because
 *  a notify: email need not belong to anyone with a login, and the person
 *  behind it is owed an unsubscribe all the same. */
export const emailPreferences = pgTable(
  "email_preferences",
  {
    tenant: text("tenant").notNull(),
    email: text("email").notNull(),
    category: text("category").notNull(),
    workspace: text("workspace").notNull().default(""),
    enabled: boolean("enabled").notNull(),
    /** settings | unsubscribe | api */
    source: text("source").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.email, t.category, t.workspace] })],
);

/** The platform operator's setting for one feature flag. The flags themselves —
 *  name, owner, default, rollout — are code (flags.ts), like the plans;
 *  a row is only a decision that differs from the code. `tenant` is '' for
 *  the install-wide row, which may set `enabled` (on/off for everyone not
 *  overridden) and/or `rollout` (0–100, the percentage of accounts the
 *  flag reaches by a stable hash); an account's row sets `enabled` alone
 *  and wins over both. No row: the registry's answer. Every change is on
 *  audit_log as `operator.flag.*`. */
export const featureFlags = pgTable(
  "feature_flags",
  {
    flag: text("flag").notNull(),
    tenant: text("tenant").notNull().default(""),
    enabled: boolean("enabled"),
    rollout: integer("rollout"),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.flag, t.tenant] }), index("feature_flags_tenant_idx").on(t.tenant)],
);

/** Every write to platform_settings takes the next number: never reused,
 *  never lower than one already committed by the same key. */
export const platformSettingsVersion = pgSequence("platform_settings_version_seq");

/** What the SaaS operator decided for the whole install (settings.ts):
 *  one row per key it ever set — `value` NULL is a reset — read by every
 *  pod and written only by the hosted operator console, audited as
 *  `operator.setting.*` in audit_log. */
/** jsonb as node-postgres hands it over: parsed once. drizzle's own jsonb
 *  parses a string a second time, so a text setting whose text is JSON
 *  (billing.model_prices) came back as an object and read as
 *  "[object Object]" — every call on foldrun's models refused as unpriced
 *  (e2e check on dev, 3 Nov 2026). Writes go through SQL with ::jsonb. */
const jsonbOnce = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (v) => JSON.stringify(v),
  fromDriver: (v) => v,
});

export const settingsHeartbeat = pgTable("settings_heartbeat", {
  singleton: boolean("singleton").primaryKey(),
  revision: bigint("revision", { mode: "bigint" }).notNull(),
});

export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: jsonbOnce("value"),
  version: bigint("version", { mode: "number" }).notNull().default(sql`nextval('platform_settings_version_seq')`),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** How an account meets the dated API: requests per day, by the version that
 *  answered them, and — for a route on its way out (web DEPRECATIONS) — by
 *  the route and the credential that called it, so the owner can be told
 *  which key or script to move before the sunset. `route` and `credential`
 *  are '' on the ordinary rows. Counted in memory by each web pod and added
 *  here about once a minute (api-usage.ts). */
export const apiUsage = pgTable(
  "api_usage",
  {
    tenant: text("tenant").notNull(),
    /** UTC day, YYYY-MM-DD. */
    day: text("day").notNull(),
    version: text("version").notNull(),
    route: text("route").notNull().default(""),
    credential: text("credential").notNull().default(""),
    requests: integer("requests").notNull().default(0),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.day, t.version, t.route, t.credential] }),
    index("api_usage_route_day_idx").on(t.route, t.day),
  ],
);

/** The usage batches already added to api_usage (FOL-476): one row per batch
 *  id, written in the same statement as the counts, so a batch sent again
 *  after an answer was lost (the write had committed) adds nothing twice.
 *  Pruned after a day (api-usage.ts). */
export const apiUsageBatches = pgTable("api_usage_batches", {
  id: text("id").primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().default(now()),
});

/** Each deprecation warning mailed: one row per account, route and step
 *  (seen, 90d, 30d, 7d), so a step is mailed once however many web pods run
 *  the hourly pass. */
export const apiDeprecationNotices = pgTable(
  "api_deprecation_notices",
  {
    tenant: text("tenant").notNull(),
    route: text("route").notNull(),
    step: text("step").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.route, t.step] })],
);

/** The dashboard assistant's conversations, one row each, private to the
 *  person (or key) who had them: what they asked, what it answered, and the
 *  files it proposed that were not saved yet. `owner` is `<kind>:<id>` of the
 *  actor. Searched by title and text, listed newest first. */
export const assistantConversations = pgTable(
  "assistant_conversations",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    owner: text("owner").notNull(),
    title: text("title").notNull(),
    messages: jsonb("messages").notNull(),
    files: jsonb("files").notNull().default(sql`'[]'::jsonb`),
    messageCount: integer("message_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [index("assistant_conversations_owner_idx").on(t.tenant, t.owner, t.updatedAt.desc())],
);

/** Assistant replies waiting for, or held by, a worker. A row lives only
 *  while the reply is queued or running: the reply's events and its result
 *  are written beside the account's files, and the row goes when it ends.
 *  `heartbeat_at` is how a reply whose worker died is told from a slow one. */
export const assistantJobs = pgTable(
  "assistant_jobs",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    payload: jsonb("payload").notNull(),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true }).notNull().default(now()),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    claimedBy: text("claimed_by"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  },
  (t) => [index("assistant_jobs_pending_idx").on(t.claimedAt, t.enqueuedAt), index("assistant_jobs_tenant_idx").on(t.tenant)],
);

/**
 * A2A tasks (1 Nov 2026): an outside agent's request to a published flow,
 * over the Agent2Agent protocol, and the run that serves it. The protocol's
 * state lives here, never on the run record (which carries only `trigger:
 * "a2a"` and the task id): who asked (the A2A key's principal), their
 * messageId and a fingerprint of what they sent — the row is written BEFORE
 * the run is enqueued, so a retried message finds it and starts nothing —
 * and the context it groups under. `state` is the last projection of the run
 * (TASK_STATE_*), or "admitting" while the start is in flight; ListTasks
 * sorts and filters on it.
 */
export const a2aTasks = pgTable(
  "a2a_tasks",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    flow: text("flow").notNull(),
    runId: text("run_id"),
    contextId: text("context_id").notNull(),
    callerKeyId: text("caller_key_id").notNull(),
    messageId: text("message_id").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    state: text("state").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
    /** The caller's message as received, bounded by the request limits. */
    lastMessage: jsonb("last_message"),
  },
  (t) => [
    uniqueIndex("a2a_tasks_message_idx").on(t.tenant, t.workspace, t.flow, t.callerKeyId, t.messageId),
    index("a2a_tasks_caller_idx").on(t.tenant, t.workspace, t.callerKeyId, t.updatedAt),
    index("a2a_tasks_run_idx").on(t.tenant, t.runId),
  ],
);

/** foldrun's models (3 Nov 2026): what an account chose to run on when no
 *  provider: block says otherwise — its own key (the vault's, Settings →
 *  Model) or the platform's for one provider. A choice, never an
 *  entitlement: the gateway decides each call (model-gateway.ts). One
 *  validated write per change, through PUT /v1/organization/model only; not a
 *  vault entry, so the secrets API cannot write it and a workspace cannot
 *  shadow it. */
export const accountModelChoice = pgTable("account_model_choice", {
  tenant: text("tenant").primaryKey(),
  /** "own" | "foldrun". */
  source: text("source").notNull(),
  /** anthropic | openai | gemini | openrouter; null with source "own". */
  provider: text("provider"),
  version: integer("version").notNull().default(1),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** foldrun's models (3 Nov 2026): the platform's own key for each provider,
 *  set by an operator in the console (op settings.model-key) — never in the
 *  environment or a manifest. Sealed (AES-256-GCM, bound to its provider)
 *  under a key derived from the install key (model-keys.ts); only the
 *  egress proxy opens one, per call. `hint` is the last four characters,
 *  all anyone is ever shown again. */
export const platformModelKeys = pgTable("platform_model_keys", {
  /** anthropic | openai | gemini | openrouter. */
  provider: text("provider").primaryKey(),
  sealed: text("sealed").notNull(),
  hint: text("hint").notNull(),
  version: integer("version").notNull().default(1),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** One row per call the model gateway let through on the platform's key:
 *  the bill for foldrun's models comes from here, never from what a step
 *  reports (a sandbox's own curl is metered the same). Written `open` with
 *  the call's estimate BEFORE it is forwarded — so a crash mid-stream still
 *  leaves a charge — and closed with the usage the provider reported.
 *  `day` (UTC) and `cost_usd` (the price list's, before margin; the
 *  estimate while open) are what the daily cap sums under the account's
 *  advisory lock. Settled into the ledger by request id, idempotently. */
export const modelUsage = pgTable(
  "model_usage",
  {
    /** The gateway's id for the call: the ledger's idempotency key. */
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** UTC day, YYYY-MM-DD. */
    day: text("day").notNull(),
    /** What made the call: "run" (a step, by run id and step index) or a
     *  host job ("grade", "judge", "draft", "assistant"). */
    kind: text("kind").notNull(),
    runId: text("run_id"),
    step: integer("step"),
    job: text("job"),
    /** FOL-168: the end customer the call was for (a run's or a gateway call's); null when none was named. */
    customer: text("customer"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    /** Fast at reservation, cleared if the provider reports standard.
     *  Null for ordinary requests and historical rows. */
    speed: text("speed"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 14, scale: 6 }).notNull(),
    /** "open" (estimate held) | "closed" (usage reported) | "estimated"
     *  (no usage came back: charged at the estimate). */
    status: text("status").notNull(),
    priceVersion: integer("price_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** The ledger line that charged it; null until settled. */
    settledKey: text("settled_key"),
    /** When it was claimed for that line: what the recovery pass for a
     *  claim whose line never landed counts its window from — not the
     *  call's own age, since a backlog is claimed late (0035). */
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** The call's last sign of life: set while its reply is still coming
     *  in (touchCall). The sweep ages an open call from here, not from
     *  its start, so a long stream is not charged as a lost one (FOL-592).
     *  Null: no sign yet, aged from created_at. */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** The margin in force when the call was held (10 Nov 2026): it is
     *  charged at cost_usd × margin, so a margin changed later does not
     *  re-price it — not in the ledger, not against a gateway key's limits.
     *  Null on rows from before (charged at the margin when settled). */
    margin: numeric("margin", { precision: 10, scale: 6 }),
    /** True when a plan the account bought stood behind the call at its
     *  admission (15 Nov 2026, billing().planCover): it is settled against
     *  the plan's allowance, not the wallet — decided once, here, so what
     *  happens between the call and its settlement changes nothing. */
    covered: boolean("covered"),
    /** When settlement moved this covered call into the plan's sums. The
     *  default reads as counted (rows an older release wrote are counted by
     *  its own settlement); this release writes NULL — pending — for each
     *  covered call it admits (FOL-208, migration 0068). */
    coveredCountedAt: timestamp("covered_counted_at", { withTimezone: true }).default(sql`'1970-01-01 00:00:00+00'`),
    /** Why this call's payer is who it is, decided at admission (FOL-208):
     *  "plan" (room), "plan-finishing" (a run finishing past the allowance),
     *  "wallet-extra-usage" (past the allowance), "wallet"
     *  (no plan for this call: none, or not its provider), "wallet-login"
     *  (a login key's extra usage). The supply is the provider column.
     *  Null on rows from before. */
    payerReason: text("payer_reason"),
    // What the call is billed at when no usage comes back. Set only when
    // the hold is above it (an account key's wallet bound, FOL-208), so a
    // call left open is settled at its estimate, never at the bound.
    estimateUsd: numeric("estimate_usd", { precision: 14, scale: 6 }),
    /** FOL-595: the member who pays for the call — their user id (a run's
     *  payer, or the person behind a `foldrun login` key). NULL:
     *  unattributed (automation, a key not minted for a person, rows from
     *  before). Not `payer_reason`, which says plan or wallet. */
    payer: text("payer"),
    /** One wallet (docs/one-wallet-plan.md): the start of the subscription
     *  period whose credits pay for this covered call, set when it is held.
     *  It is counted there and in the week of created_at, whenever it
     *  closes. NULL: not paid that way. */
    subPeriod: timestamp("sub_period", { withTimezone: true }),
    /** FOL-660: the run step's own meter id (StepRecord.meterId), from the
     *  lease the call came through: which step of the run made it, stable
     *  across its leases and retries, where `step` is only the index it had
     *  then (records spliced in later move it). NULL: not a run step's call,
     *  or a row from before. */
    meter: text("meter"),
    /** Who served it (one wallet, slice 5): "login", "api" or "bedrock", for a
     *  Claude call the door sent. NULL: nothing came back, or not told. */
    route: text("route"),
    // A batch releases all its round and tool holds once its result is durable.
    batchAttempt: text("batch_attempt"),
    batchBillable: boolean("batch_billable"),
    batchArtifactSaved: boolean("batch_artifact_saved").notNull().default(false),
    batchLastSeenAt: timestamp("batch_last_seen_at", { withTimezone: true }),
    batchSettleAfter: timestamp("batch_settle_after", { withTimezone: true }),
    batchOutcome: jsonb("batch_outcome"),
  },
  (t) => [
    index("model_usage_batch_attempt_idx").on(t.batchAttempt).where(sql`${t.batchAttempt} IS NOT NULL`),
    index("model_usage_tenant_day_idx").on(t.tenant, t.day),
    index("model_usage_run_idx").on(t.tenant, t.runId),
    index("model_usage_unsettled_idx").on(t.settledKey, t.status),
    // The covered calls not yet in a plan's counted sums, by account: what
    // every plan admission reads (model-usage pendingCovered), kept to the
    // pending few however long an account's history grows.
    index("model_usage_pending_covered_idx").on(t.tenant).where(sql`${t.covered} = true AND ${t.coveredCountedAt} IS NULL`),
    // Calls the balance pays, by when they were settled: an admission reads
    // the open ones and the last hour's (extra-usage.ts openCalls).
    index("model_usage_uncovered_idx").on(t.tenant, t.settledAt).where(sql`${t.covered} IS NOT TRUE AND (${t.settledKey} IS NULL OR ${t.settledAt} IS NOT NULL)`),
    // A gateway key's spend (job `gateway:<key id>`), in all and per day:
    // read on every call it makes (10 Nov 2026). Without it the sums scanned
    // every row the account ever wrote.
    index("model_usage_job_idx").on(t.tenant, t.job, t.day),
    // FOL-168: an end customer's model spend by day (its daily limit, usage per customer).
    index("model_usage_customer_idx").on(t.tenant, t.customer, t.day).where(sql`${t.customer} IS NOT NULL`),
  ],
);

/** Folders sent from a user's machine for an agent to work on (Part B3,
 *  10 Nov 2026). The archive is in the blob store under its hash
 *  (`snapshots/<tenant>/<sha256>.tar.gz`); this row is who may use it, and for
 *  how long. One row per workspace and hash: the same folder sent twice is
 *  one snapshot. Unattached ones expire; one a run uses is kept with it. */
export const snapshots = pgTable(
  "snapshots",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    sha256: text("sha256").notNull(),
    files: integer("files").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    compressedBytes: integer("compressed_bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Every run that uses it: kept while any of them is (the sweep drops
     *  the ids of runs that are gone). One record serves many runs. */
    runIds: text("run_ids").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.sha256] }), index("snapshots_expiry").on(t.expiresAt)],
);

/** Running totals for model-call admission (10 Nov 2026): what an account
 *  spent today and what a gateway key spent (in all and today), each kept as
 *  one row and moved in the same transaction as the model_usage row it
 *  covers. Holding a call is one conditional UPDATE — no sum over the day,
 *  no lock over the whole account: before, every call summed every row the
 *  account wrote that day under an advisory lock (96 calls/s at 50k rows,
 *  against 396 at none). A missing row (a new day, a first call) is filled
 *  from the model_usage sum once.
 *
 *  scope: `day:<YYYY-MM-DD>` (the account's day, at list price, open
 *  estimates included), `job:<job>` and `jobday:<job>:<YYYY-MM-DD>` (a
 *  gateway key, in dollars charged: cost × each row's margin). */
export const modelSpend = pgTable(
  "model_spend",
  {
    tenant: text("tenant").notNull(),
    scope: text("scope").notNull(),
    usd: numeric("usd", { precision: 16, scale: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.scope] })],
);

/** One row per run: its funnel, what it held and used, what it cost and how
 *  it ended (FOL-122) — the platform's wide event, for our debugging, the
 *  SLOs, cold-start work and, later, the customer's run timeline.
 *  Metadata only, as the run record has it (ids, names, figures, classes);
 *  never a prompt, a reply or an error's words (core run-event.ts).
 *
 *  Written three times: at the run's first enqueue (queued_at,
 *  queue_eligible_at — in the same transaction as its job), at its first
 *  claim (claimed_at), and when it ends (everything the record says),
 *  plus the hourly sweep for a run that ended without its end write. The
 *  queue columns are the FIRST enqueue's and claim's; the end write never
 *  touches them. Pruned with run history (runs.retention_days, by
 *  finished_at), deleted with the account. */
export const runEvents = pgTable(
  "run_events",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    runId: text("run_id").notNull(),
    /** The flow's name, or the agent's (kind `agent`). Null until the end
     *  write: the enqueue does not read the record. */
    flow: text("flow"),
    kind: text("kind"),
    test: boolean("test").notNull().default(false),
    /** The record's status at the last write. */
    status: text("status"),
    errorClass: text("error_class"),
    failureKind: text("failure_kind"),
    failureScope: text("failure_scope"),
    /** good | bad | excluded (core run-event.ts sloOutcome), why, and the
     *  version of the rule that said so. */
    slo: text("slo"),
    sloReason: text("slo_reason"),
    rulesVersion: integer("rules_version"),
    image: text("image"),
    model: text("model"),
    size: text("size"),
    // The funnel (core run-event.ts FUNNEL).
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    queuedAt: timestamp("queued_at", { withTimezone: true }),
    /** The later of queued_at and the first job's not_before. */
    queueEligibleAt: timestamp("queue_eligible_at", { withTimezone: true }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /** A worker began driving it (run.drivenAt). */
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    podReadyAt: timestamp("pod_ready_at", { withTimezone: true }),
    sandboxUpAt: timestamp("sandbox_up_at", { withTimezone: true }),
    firstOutputAt: timestamp("first_output_at", { withTimezone: true }),
    /** Any step's earliest model output (parallel steps). */
    earliestOutputAt: timestamp("earliest_output_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** The funnel step: its index, its start-up marks in seconds from
     *  startup_at, and whether that origin is the executor's (`exact`) or
     *  the attempt's start (`estimated`, records before 5 Nov 2026). */
    funnelStep: integer("funnel_step"),
    startup: jsonb("startup"),
    startupAt: timestamp("startup_at", { withTimezone: true }),
    origin: text("origin"),
    steps: integer("steps"),
    sandboxedSteps: integer("sandboxed_steps"),
    attempts: integer("attempts"),
    /** Summed over every attempt of every step the run executed. */
    costUsd: numeric("cost_usd", { precision: 14, scale: 6 }),
    computeSecs: doublePrecision("compute_secs"),
    startupSecs: doublePrecision("startup_secs"),
    /** The largest one step's sandbox held and the most one used (each
     *  step's last attempt) — not the run's capacity, and possibly two
     *  steps' figures. CPU busy/throttled seconds are summed. Disk used is
     *  not measured in the sandbox: null, never estimated. */
    cpuLimit: doublePrecision("cpu_limit"),
    cpuBusySecs: doublePrecision("cpu_busy_secs"),
    cpuThrottledSecs: doublePrecision("cpu_throttled_secs"),
    memLimitGib: doublePrecision("mem_limit_gib"),
    memPeakBytes: bigint("mem_peak_bytes", { mode: "number" }),
    diskLimitGib: doublePrecision("disk_limit_gib"),
    diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
    /** The ops trace's delivery (FOLDRUN_OPS_OTLP_URL): null (not asked
     *  for), pending, sent or abandoned; tries; and the lease of whoever is
     *  sending it — a token, so only that sender settles it. */
    traceState: text("trace_state"),
    traceAttempts: integer("trace_attempts").notNull().default(0),
    traceClaim: text("trace_claim"),
    traceClaimedAt: timestamp("trace_claimed_at", { withTimezone: true }),
    /** This run's end is in `run_finish_counts` (set in the same transaction
     *  as its increment, so a repeated end write counts once). */
    counted: boolean("counted").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    primaryKey({ name: "run_events_pkey", columns: [t.tenant, t.workspace, t.runId] }),
    index("run_events_finished_idx").on(t.finishedAt),
    // The sweep reads the open rows it looked at longest ago (run-events.ts).
    index("run_events_open_idx").on(t.updatedAt).where(sql`${t.finishedAt} IS NULL`),
    index("run_events_trace_idx").on(t.traceState).where(sql`${t.traceState} = 'pending'`),
  ],
);

/** Runs that finished, ever, by outcome and error class: the counter behind
 *  `foldrun_runs_finished_total` on /v1/metrics (7 Nov 2026, FOL-115).
 *  `run_events` rows are pruned with run history, so a count of them can go
 *  down; this table only goes up. Written once per run, in the transaction
 *  that first stamps the run's `finished_at` (run-events.ts recordRunEnded).
 *  Test runs are not counted. No account, workspace, flow or run is here:
 *  both columns are closed sets (completed | failed; core ERROR_CLASSES or
 *  `none`). */
export const runFinishCounts = pgTable(
  "run_finish_counts",
  {
    outcome: text("outcome").notNull(),
    errorClass: text("error_class").notNull(),
    n: bigint("n", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ name: "run_finish_counts_pkey", columns: [t.outcome, t.errorClass] })],
);

// ---------------------------------------------------------------- FOL-126 phase 2
//
// The pointers of the storage refactor (docs/paas-adr.md, FOL-126). Bytes live
// in the blob store; everything that says WHICH bytes, and everything the
// platform accumulates about a workspace, is a row here. Expand-only: every
// table is new, nothing released reads or writes any of them.

/** A workspace's current revision on one head. Two heads per workspace: the
 *  `workspace` head (everything authored) and the `state` head (`state/`),
 *  decided separately so a per-step state checkpoint never makes a source
 *  save replay. Moved by compare-and-set on `revision_id`, never by seq. */
export const workspaceHeads = pgTable(
  "workspace_heads",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    scope: text("scope").notNull().default("workspace"),
    revisionId: text("revision_id").notNull(),
    seq: integer("seq").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.scope] }), check("workspace_heads_scope_chk", sql`${t.scope} IN ('workspace', 'state')`)],
);

/** Every revision: who, when, why, the parent, and the manifest ids it names
 *  (the other side's is the empty manifest). Never rewritten; a restore is a
 *  new row with `restored_from`. */
export const workspaceRevisions = pgTable(
  "workspace_revisions",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    scope: text("scope").notNull().default("workspace"),
    seq: integer("seq").notNull(),
    parentId: text("parent_id"),
    authored: text("authored").notNull(),
    state: text("state").notNull(),
    by: text("by").notNull(),
    message: text("message").notNull(),
    opId: text("op_id").notNull(),
    restoredFrom: text("restored_from"),
    conflicts: text("conflicts").array(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [uniqueIndex("workspace_revisions_seq_idx").on(t.tenant, t.workspace, t.scope, t.seq), index("workspace_revisions_created_idx").on(t.tenant, t.createdAt)],
);

/** Every finished operation, including one that changed nothing: a retry after
 *  a lost answer gets the original outcome even if the head has moved on, and
 *  an op id reused for a different request (digest) is refused. */
export const workspaceOps = pgTable(
  "workspace_ops",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    scope: text("scope").notNull().default("workspace"),
    opId: text("op_id").notNull(),
    digest: text("digest").notNull(),
    outcome: text("outcome").notNull(),
    revisionId: text("revision_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.scope, t.opId] })],
);

/** The storage/ file index: path → blob. Two writers of different paths
 *  never touch each other's row, which is what the phase 0 file lock stood in
 *  for. */
export const workspaceFiles = pgTable(
  "workspace_files",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    path: text("path").notNull(),
    sha: text("sha").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    mime: text("mime").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    by: text("by").notNull(),
    /** Why the run that saved these bytes marked them (FOL-808): it found
     *  one of its secrets in them. Null for any other file. */
    secret: text("secret"),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.workspace, t.path] }),
    index("workspace_files_sha_idx").on(t.tenant, t.sha),
    index("workspace_files_api_id_idx").on(t.tenant, t.workspace, sql`split_part(${t.path}, '/', 2)`).where(sql`${t.path} LIKE 'api-files/%'`),
  ],
);

/** "This holder still needs this object": what a blob sweeper must never
 *  delete (core blob-pins.ts). `kind` is blob | manifest; `holder_kind` is
 *  publish (an in-flight publish's blobs, with a lease), revision (its two
 *  manifests, no lease, set in the commit's own transaction) or run (the base
 *  revision a run was staged from, with a lease its worker renews). A pin whose
 *  lease has passed protects nothing. */
export const blobPins = pgTable(
  "blob_pins",
  {
    tenant: text("tenant").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    holderKind: text("holder_kind").notNull(),
    holderId: text("holder_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.kind, t.ref, t.holderKind, t.holderId] }),
    index("blob_pins_holder_idx").on(t.tenant, t.holderKind, t.holderId),
    index("blob_pins_expiry_idx").on(t.expiresAt).where(sql`${t.expiresAt} IS NOT NULL`),
    check("blob_pins_kind_chk", sql`${t.kind} IN ('blob', 'manifest')`),
    check("blob_pins_holder_chk", sql`${t.holderKind} IN ('publish', 'revision', 'run', 'move')`),
  ],
);

/** Every run, whole: the record (steps, events, cost, result) as the file held
 *  it, plus the columns a list needs so a list never opens a record. Last
 *  write wins, as the file did; `live` marks queued / running / parked. */
/** What a step was handed and started from (FOL-126 phase 7, core step-state.ts):
 *  small JSON per (run, kind, ref), deleted with the run, workspace and account. */
export const runStepState = pgTable(
  "run_step_state",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    runId: text("run_id").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull().default(""),
    data: jsonb("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.runId, t.kind, t.ref] })],
);

// The platform's own small bookkeeping per account (13 Nov 2026, FOL-126):
// the daily-accrual day, unsettled runs, pause notices told, runtime warm-up
// status, the audit prune day (marks.ts). tenant "" is the platform itself.
export const platformMarks = pgTable(
  "platform_marks",
  {
    tenant: text("tenant").notNull(),
    kind: text("kind").notNull(),
    key: text("key").notNull().default(""),
    data: jsonb("data").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.kind, t.key] }), index("platform_marks_kind_idx").on(t.kind)],
);

// FOL-126, the last files on the volume (13 Nov 2026): a workspace's small
// state that was files in its folder — webhook generations, eval results,
// grader cursors, the deployed commit, captured tool calls (workspace_docs:
// one document per kind and key) and the logs beside them — webhook
// deliveries, eval history, grades (workspace_logs: append-only per kind).
// Core's DocsPort (records.ts); records-pg.ts is the only writer.
export const workspaceDocs = pgTable(
  "workspace_docs",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    data: jsonb("data").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.kind, t.key] })],
);

export const workspaceLogs = pgTable(
  "workspace_logs",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    kind: text("kind").notNull(),
    data: jsonb("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [index("workspace_logs_scope_idx").on(t.tenant, t.workspace, t.kind, t.id)],
);

export const runRecords = pgTable(
  "run_records",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    runId: text("run_id").notNull(),
    flow: text("flow"),
    status: text("status").notNull(),
    live: boolean("live").notNull().default(false),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    /** The run index row: what listRunSummaries returns. */
    summary: jsonb("summary").notNull(),
    /** The whole RunRecord, events included. */
    record: jsonb("record").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.workspace, t.runId] }),
    index("run_records_list_idx").on(t.tenant, t.workspace, t.startedAt),
    index("run_records_live_idx").on(t.tenant, t.workspace).where(sql`${t.live}`),
    index("run_records_updated_idx").on(t.updatedAt).where(sql`${t.live}`),
    // FOL-162: a conversation's earlier turns (records-pg runsInContext) —
    // only the runs that belong to one carry a context key.
    index("run_records_context_idx")
      .on(t.tenant, t.workspace, sql`(${t.summary} -> 'context' ->> 'key')`, t.startedAt)
      .where(sql`(${t.summary} -> 'context' ->> 'key') IS NOT NULL`),
    // A conversation's checkpoint lookup (records-pg conversationWindow.checkpoint):
    // only runs whose summary says `checkpoint`, newest first.
    index("run_records_checkpoint_idx")
      .on(t.tenant, t.workspace, sql`(${t.summary} -> 'context' ->> 'key')`, t.startedAt)
      .where(sql`(${t.summary} ->> 'checkpoint') = 'true'`),
    // The turns a checkpoint does not cover (conversationWindow.turns): a range of
    // finished_at within one conversation, so the count reads the uncovered turns only.
    index("run_records_context_finished_idx")
      .on(t.tenant, t.workspace, sql`(${t.summary} -> 'context' ->> 'key')`, t.finishedAt)
      .where(sql`(${t.summary} -> 'context' ->> 'key') IS NOT NULL`),
    // FOL-168: an end customer's open runs (records-pg openRunsOfCustomer).
    index("run_records_customer_live_idx")
      .on(t.tenant, sql`(${t.summary} ->> 'customer')`)
      .where(sql`${t.live} AND (${t.summary} ->> 'customer') IS NOT NULL`),
  ],
);

/** Why a trigger did or did not become a run (core trigger-log.ts): one row per
 *  firing, the newest 500 per workspace kept. */
export const triggerEvents = pgTable(
  "trigger_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    t: text("t").notNull(),
    flow: text("flow").notNull(),
    trigger: text("trigger").notNull(),
    outcome: text("outcome").notNull(),
    detail: text("detail"),
    runId: text("run_id"),
  },
  (x) => [index("trigger_events_ws_idx").on(x.tenant, x.workspace, x.id)],
);

/** The revision journal (FOL-126 phase 4): a change written down BEFORE it is
 *  committed as a revision, and removed once it is. It used to be files on the
 *  shared volume; a row has no volume to depend on. One row per entry; `aside`
 *  keeps a torn entry out of every later replay without destroying it. */
export const revisionJournal = pgTable(
  "revision_journal",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    entryId: text("entry_id").notNull(),
    entry: jsonb("entry").notNull(),
    aside: boolean("aside").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [uniqueIndex("revision_journal_entry_idx").on(t.tenant, t.workspace, t.entryId), index("revision_journal_ws_idx").on(t.tenant, t.workspace, t.seq)],
);

/** The blob sweeper's memory (FOL-126): when an object (or a workspace's
 *  leftover history) was first seen unreferenced. It is deleted only once that
 *  was long enough ago — the window a database can be restored to. `kind` is
 *  blob | manifest | workspace; `size` is the object's bytes. */
export const blobSweepMarks = pgTable(
  "blob_sweep_marks",
  {
    tenant: text("tenant").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.kind, t.ref] }), check("blob_sweep_marks_kind_chk", sql`${t.kind} IN ('blob', 'manifest', 'workspace')`)],
);

/** One row per real sweep run: when, and what it did (the report). The newest
 *  decides when the next is due. */
export const blobSweepRuns = pgTable("blob_sweep_runs", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  at: timestamp("at", { withTimezone: true }).notNull().default(now()),
  report: jsonb("report").notNull(),
});

/** A run's outputs, published to the object store (FOL-126 phase 5): which
 *  manifest holds what one agent of one run left in outputs/. One row per
 *  (account, workspace, run, agent); the manifest's blobs are pinned by
 *  `blob_pins` (holder run, id outputs:<run>:<agent>:<manifest>) while the row exists. */
export const runOutputs = pgTable(
  "run_outputs",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    runId: text("run_id").notNull(),
    agent: text("agent").notNull(),
    manifest: text("manifest").notNull(),
    files: integer("files").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.runId, t.agent] }), index("run_outputs_workspace_idx").on(t.tenant, t.workspace)],
);

/** A vault scope's secrets (FOL-126 phase 6, src/vault-pg.ts): the account's
 *  (workspace '') or one workspace's, as the same sealed records its
 *  secrets.json held — this table never holds a value in the clear. One row
 *  per scope; `gen` is the compare-and-set a read-change-write is guarded by. */
export const vaultScopes = pgTable(
  "vault_scopes",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull().default(""),
    gen: bigint("gen", { mode: "number" }).notNull().default(0),
    records: jsonb("records").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace] })],
);

/** Built runtime environments kept in the object store (FOL-126,
 *  src/runtime-archives.ts): one row per (account, image variant, kind, ref)
 *  naming the archive that holds it. tenant '' is the platform's shared layer.
 *  kind 'env' is a venv / npm prefix by spec fingerprint; 'sys' a sealed
 *  `runtime: system:` snapshot by package-set hash. The row is the head; the
 *  bytes are `runtimes/<scope>/<sha256>.tgz`. */
export const runtimeArchives = pgTable(
  "runtime_archives",
  {
    tenant: text("tenant").notNull().default(""),
    variant: text("variant").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    sha256: text("sha256").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    usedAt: timestamp("used_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.variant, t.kind, t.ref] }), index("runtime_archives_used_idx").on(t.usedAt)],
);

/** The newest token handed out for a named lock. A holder carries its token
 *  into every write the lock guards (`assertFence`); a holder that lost the lock
 *  while it was stalled finds a newer token there and is refused. */
export const lockFences = pgTable("lock_fences", {
  name: text("name").primaryKey(),
  token: bigint("token", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** Where each workspace's records live while they move off the data volume
 *  (FOL-152): `files`, `moving` (the import holds every writer off them for a
 *  moment), or `database`. Every process of the platform routes by these rows
 *  — whatever its FOLDRUN_RECORDS — so a workspace one pod moved is read and
 *  written as rows by all of them. A workspace with no row of its own takes
 *  the row ('*', '*'), the install's default, which also carries `gen`: the
 *  number every routing change bumps in its own transaction. `database` is
 *  never left again. `moving_until`: an import that died is given up on by
 *  then. */
export const recordsRouting = pgTable(
  "records_routing",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    state: text("state").notNull(),
    gen: bigint("gen", { mode: "number" }).notNull().default(0),
    movingUntil: timestamp("moving_until", { withTimezone: true }),
    /** Rows of this workspace predate the routing (FOL-126's release wrote
     *  them): a move adds the files to them, and never deletes a row for
     *  having no file. */
    legacy: boolean("legacy").notNull().default(false),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace] }), check("records_routing_state_chk", sql`${t.state} IN ('files', 'moving', 'database')`)],
);

/** Each running process's acknowledgement (FOL-152): the newest routing `gen`
 *  it routes by, written from its event loop once it does — so no record
 *  write that read an older routing is still running in it. The import waits
 *  for every process seen lately before it touches a workspace's files. */
export const recordsRoutingPods = pgTable("records_routing_pods", {
  pod: text("pod").primaryKey(),
  gen: bigint("gen", { mode: "number" }).notNull().default(0),
  beatAt: timestamp("beat_at", { withTimezone: true }).notNull().default(now()),
});

/** FOL-168: end customers an account has blocked — a partner's own users,
 *  by the opaque id the partner gives runs and gateway calls (core
 *  customer.ts). A blocked customer's runs are refused at start and at every
 *  model call; its gateway calls likewise. */
export const customerBlocks = pgTable(
  "customer_blocks",
  {
    tenant: text("tenant").notNull(),
    customer: text("customer").notNull(),
    blockedBy: text("blocked_by").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.customer] })],
);

/** Plan limits slice 1b (FOL-713 step 6, owner 5 Dec 2026): the end
 *  customers an account has named — on a run start or a gateway call — or
 *  an admin added, and whether one was forgotten since. The plan's
 *  `end_customers` figure counts the live rows (forgotten_at null); a
 *  forgotten row stays as a tombstone so no import brings it back. Design:
 *  foldrun-infra docs/plan-limits-plan.md §8i. */
export const trackedCustomers = pgTable(
  "tracked_customers",
  {
    tenant: text("tenant").notNull(),
    customer: text("customer").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().default(now()),
    via: text("via").notNull(),
    addedBy: text("added_by"),
    forgottenAt: timestamp("forgotten_at", { withTimezone: true }),
    forgottenBy: text("forgotten_by"),
    /** Made live again after a forget: the import keeps its own date. */
    revivedAt: timestamp("revived_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.customer] }),
    index("tracked_customers_live_idx").on(t.tenant).where(sql`${t.forgottenAt} IS NULL`),
    index("tracked_customers_list_idx").on(t.tenant, t.firstSeenAt, t.customer),
    check("tracked_customers_via_chk", sql`${t.via} IN ('run', 'gateway', 'import', 'admin')`),
  ],
);

/** Slice 1b's install-wide marker (key 'install': the generation, the
 *  import's passes, readiness) and each recording role's beat
 *  ('beat:<role>'). */
export const customerTracking = pgTable("customer_tracking", {
  key: text("key").primaryKey(),
  data: jsonb("data").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** Slice 1b's import checkpoints: one row per attempt (a pass of one
 *  generation, pass 2 also of one record-only deadline), account and unit
 *  (a source, or a project's run records); `problem` says why one could not
 *  finish. */
export const customerImport = pgTable(
  "customer_import",
  {
    attempt: text("attempt").notNull(),
    tenant: text("tenant").notNull(),
    unit: text("unit").notNull(),
    /** The last customer id its committed batches reached (a unit is read
     *  in batches, by id order). */
    cursor: text("cursor"),
    doneAt: timestamp("done_at", { withTimezone: true }),
    problem: text("problem"),
  },
  (t) => [primaryKey({ columns: [t.attempt, t.tenant, t.unit] })],
);

/** FOL-168: an account's limits per end customer, over the defaults
 *  (customers.ts CUSTOMER_DEFAULTS). One row per account that changed them. */
export const customerLimits = pgTable("customer_limits", {
  tenant: text("tenant").primaryKey(),
  limits: jsonb("limits").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
});

/** Files to text (12 Nov 2026, foldrun-infra docs/media-to-text-2026-11.md):
 *  one immutable result per (account, file hash, options) — what the parser
 *  and Whisper made of it, with the engines that made it (`engine_spec`). An
 *  engine upgrade never rewrites a row; a failed attempt never takes one.
 *  Never shared across accounts: a hit in another's would tell one account
 *  what another has read (extract.ts). */
export const extractArtifacts = pgTable(
  "extract_artifacts",
  {
    tenant: text("tenant").notNull(),
    sha256: text("sha256").notNull(),
    /** extract.ts optionsKey(): the options that change the text. */
    optionsKey: text("options_key").notNull(),
    engineSpec: text("engine_spec").notNull(),
    result: jsonb("result").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.sha256, t.optionsKey] })],
);

/** One extraction asked for: running in the process that took it (a promise
 *  that writes its outcome here), done, or failed. `lease_until` is moved on
 *  while it runs; a `running` row past it belongs to a process that stopped,
 *  and is failed when next read (extract.ts reapStale). */
export const extractJobs = pgTable(
  "extract_jobs",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace"),
    /** `<kind>:<id>` of the credential that asked — a person or a key. */
    actor: text("actor").notNull(),
    status: text("status").notNull(),
    options: jsonb("options").notNull(),
    result: jsonb("result"),
    error: jsonb("error"),
    /** The storage path the text is written to when it is done (`<file>.txt`). */
    writePath: text("write_path"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
  },
  (t) => [index("extract_jobs_tenant_status_idx").on(t.tenant, t.status), index("extract_jobs_created_idx").on(t.createdAt)],
);

/**
 * Tools on demand (14 Nov 2026, tool-pod.ts): a caller using an account's
 * Whisper pod — `/talk`, or the speech in a file — holds one of these while
 * it does. The worker keeps a pod for every (tenant, tool) with a live
 * lease and deletes it after the idle window with none. An ended lease is
 * kept (lease_until in the past) for a day, so a pod is always someone's,
 * then swept. The parser's lease is its extract_jobs row instead.
 */
export const toolLeases = pgTable(
  "tool_leases",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** stt-gen | stt-fa (tool-pod.ts KINDS). */
    tool: text("tool").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
  },
  (t) => [index("tool_leases_until_idx").on(t.leaseUntil), index("tool_leases_tenant_tool_idx").on(t.tenant, t.tool)],
);

/**
 * Session messages (19 Nov 2026): what one session — a person in
 * `foldrun code`, a script, an agent's caller — sends another conversation
 * of the same project. A message waits until the person in that
 * conversation includes it in a turn: that turn's run claims it
 * (`claimed_run`) when it is made, and carries it on its record, so a retry
 * reads the same ones. Never delivered into a running step (that is
 * POST …/runs/<id>/message). `context_key` is core conversation.ts
 * contextKey — the plain project scope, the same one `--context` joins.
 * `claim_token` holds a claim while the run is being made; a failed start
 * frees it.
 */
export const sessionMessages = pgTable(
  "session_messages",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    contextKey: text("context_key").notNull(),
    contextId: text("context_id").notNull(),
    /** `<kind>:<id>` of the credential that sent it — a person or a key. */
    sender: text("sender").notNull(),
    /** What the receiver is shown as the sender: a person's name or a key's. */
    senderName: text("sender_name").notNull(),
    /** The sender's own conversation, when it was sent from one. */
    fromContext: text("from_context"),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    claimToken: text("claim_token"),
    claimedRun: text("claimed_run"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /** Where the sender runs, stamped by the platform and never claimed: `cloud` (the platform sent for a cloud turn) or
     *  `local` (a person's key sent it). Null on a row from before the stamp: none shown (messaging plan, design 2). */
    fromPlace: text("from_place"),
    /** The sender had taken in outside content (web, files, other people's messages). Null = not reported = counts as
     *  outside (design 4). */
    outside: boolean("outside"),
    /** An answer the platform sent back for a session's cloud turn (FOL-466, design 7): `<run>:<recipient session>`.
     *  Unique, so a completion that is retried inserts nothing new. Null on every other message. */
    replyKey: text("reply_key"),
  },
  (t) => [
    index("session_messages_context_idx").on(t.tenant, t.workspace, t.contextKey, t.createdAt),
    index("session_messages_created_idx").on(t.createdAt),
    /** What a conversation sent, and the thread between two (FOL-307). */
    index("session_messages_from_idx").on(t.tenant, t.workspace, t.fromContext, t.createdAt),
    uniqueIndex("session_messages_reply_key_idx").on(t.tenant, t.replyKey).where(sql`${t.replyKey} IS NOT NULL`),
  ],
);

/**
 * A koder session's cloud turn the platform admitted as that session's (FOL-466, messaging plan design 5, 7): asked for
 * at run creation by the session's own owner, not a test. Only an admitted turn sends as the session (session_send),
 * takes its messages mid-turn, and has its answer sent back by the platform (`replies` = 'platform'). Any other run
 * under the session's context does none of these. One row per run, kept with the project (renamed and deleted with it).
 */
export const sessionTurns = pgTable(
  "session_turns",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    runId: text("run_id").notNull(),
    contextKey: text("context_key").notNull(),
    contextId: text("context_id").notNull(),
    /** The session's owner, who started the turn (a person's id). */
    owner: text("owner").notNull(),
    /** What messages it sends are signed with: the owner's name as the client's sign-in gave it at admission. */
    ownerName: text("owner_name").notNull(),
    /** 'platform' when the platform answers the senders whose messages the turn carried; null: the client does. */
    replies: text("replies"),
    /** What the client reported of the conversation when it started the turn: false only when it said it had read
     *  nothing from outside; null = not reported = outside. */
    startOutside: boolean("start_outside"),
    /** Sessions this turn wrote to itself (session_send): no automatic answer goes to them a second time. */
    sentTo: text("sent_to").array().notNull().default(sql`'{}'::text[]`),
    /** When the platform finished answering (or found nothing to answer). */
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.runId] }),
    index("session_turns_context_idx").on(t.tenant, t.workspace, t.contextKey),
    index("session_turns_unanswered_idx").on(t.createdAt).where(sql`${t.answeredAt} IS NULL`),
  ],
);

/**
 * The registry of koder sessions (messaging plan, design 1): a session is registered when it is made, as the person
 * signed in, and its owner never changes. Nothing else creates an owner. An id with no row is a legacy id: it has no owner
 * and gets none.
 */
export const codeSessions = pgTable(
  "code_sessions",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    contextKey: text("context_key").notNull(),
    contextId: text("context_id").notNull(),
    /** The person (their id) who registered it. */
    owner: text("owner").notNull(),
    /** The client that registered it (a laptop client id, or `cloud`). */
    client: text("client"),
    archived: boolean("archived").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.contextKey] })],
);

/**
 * What a session's owner allowed (design 3, 4): a row is "the receiver takes this sender's messages without asking"
 * (inbound) when `direction` is `in`, and "the sender may write to the receiver unasked" (outbound) when it is `out`.
 * Granted by the owner of the session that holds the grant. Revoked, never deleted. Checked at delivery.
 */
export const sessionTrust = pgTable(
  "session_trust",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    direction: text("direction").notNull(),
    receiverKey: text("receiver_key").notNull(),
    receiverId: text("receiver_id").notNull(),
    senderKey: text("sender_key").notNull(),
    senderId: text("sender_id").notNull(),
    grantedBy: text("granted_by").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().default(now()),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("session_trust_pair_idx").on(t.tenant, t.workspace, t.direction, t.receiverKey, t.senderKey),
    check("session_trust_direction", sql`${t.direction} in ('in','out')`),
  ],
);

/**
 * One cloud browser call with no run behind it (FOL-313, foldrun-infra
 * docs/web-browse-backend-plan.md): web_browse on /v1/messages, and the
 * laptop's cloud browser. The gateway writes the row and waits; a worker
 * claims it (FOR UPDATE SKIP LOCKED), makes one single-use browse pod under
 * a browse-job egress lease, sends its one call, writes the answer and
 * deletes the pod. States: queued → running → done | failed | unknown (a
 * worker lost it after the call was sent: never sent again) | cancelled.
 * Rows are kept an hour for the sweep, then deleted.
 */
export const browseJobs = pgTable(
  "browse_jobs",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** The gateway key that asked, for the per-key limit. */
    keyId: text("key_id"),
    /** The caller's Idempotency-Key: a retry finds this job, never a second. */
    invocation: text("invocation"),
    /** The typed input (browse-jobs.ts BrowseInput), never argv. */
    input: jsonb("input").notNull(),
    state: text("state").notNull(),
    /** The caller left: a worker stops what it is doing for it, even a call
     *  already sent (its process group is killed). */
    cancelRequested: boolean("cancel_requested").notNull().default(false),
    /** The worker that claimed it, and the pod it made (the sweep's names). */
    worker: text("worker"),
    podName: text("pod_name"),
    /** The answer (BrowseResult) or why not. */
    result: jsonb("result"),
    error: text("error"),
    /** The one deadline from admission to answer. */
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("browse_jobs_state_idx").on(t.state, t.createdAt), index("browse_jobs_tenant_idx").on(t.tenant, t.state), uniqueIndex("browse_jobs_invocation_idx").on(t.tenant, t.invocation)],
);

/**
 * One code_run call (FOL-303; owner, 1 Dec 2026: D1–D12, foldrun-infra
 * docs/platform-tools-plan.md): a bash command in a single-use pod with no
 * network, with no run behind it. The gateway holds the most it can cost on
 * the meter (hold_id) and writes the row; a worker claims it under the
 * account's room lock, makes the pod, sends its one call, and writes the
 * answer with what it is charged (charge_usd) in one statement; the hold is
 * then settled from the row (settled_at). The input is blanked when the job
 * ends; the row and its result are deleted after a day (D12).
 */
/** A step's pod admitted and about to be made (FOL-303, D8 option (a), owner 1 Dec 2026): written under the account's
 *  room lock by the worker that admitted it, so a code claim on another worker counts it before the pod is listed.
 *  Counted until the pod shows or the row expires; never deleted on success (a delete could land between another
 *  check's pod list and its lock). */
export const podReservations = pgTable(
  "pod_reservations",
  {
    pod: text("pod").primaryKey(),
    tenant: text("tenant").notNull(),
    vcpu: doublePrecision("vcpu").notNull(),
    memGiB: doublePrecision("mem_gib").notNull(),
    diskGiB: doublePrecision("disk_gib").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("pod_reservations_tenant_idx").on(t.tenant, t.expiresAt)],
);

export const codeJobs = pgTable(
  "code_jobs",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    keyId: text("key_id"),
    customer: text("customer"),
    /** The caller's Idempotency-Key, bound to its key and customer. */
    invocation: text("invocation"),
    /** sha256 of input + options: the key reused for another call is refused. */
    fingerprint: text("fingerprint").notNull(),
    input: jsonb("input").notNull(),
    options: jsonb("options").notNull(),
    /** The size given (name, vcpu, memGiB, diskGiB): what it is charged on. */
    size: jsonb("size").notNull(),
    /** The compute prices it was admitted under; null where nothing is charged. */
    rates: jsonb("rates"),
    /** The meter's hold (model_usage.id). */
    holdId: text("hold_id"),
    /** The second hold when the plan's credit could not hold all of it (D10): the wallet's part, settled after the
     *  plan's. hold_usd is the first hold's amount (the plan's), what it settles up to. */
    hold2Id: text("hold2_id"),
    holdUsd: numeric("hold_usd", { precision: 14, scale: 6 }),
    state: text("state").notNull(),
    cancelRequested: boolean("cancel_requested").notNull().default(false),
    worker: text("worker"),
    podName: text("pod_name"),
    result: jsonb("result"),
    error: text("error"),
    chargeUsd: numeric("charge_usd", { precision: 14, scale: 6 }),
    /** The seconds charged (kept after the answer is dropped at a day): the Usage page's code meter. */
    chargedSecs: integer("charged_secs"),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull().default(now()),
    startDeadline: timestamp("start_deadline", { withTimezone: true }).notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    startedAt: timestamp("started_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** The container it runs in (code_containers, Anthropic's code_execution): null for a one-call code_run. */
    containerId: text("container_id"),
    /** Where the previous call's idle ended, as this call learned it (its send, or its pod's stop): read before any
     *  guess when that idle is closed. */
    idleEndAt: timestamp("idle_end_at", { withTimezone: true }),
  },
  (t) => [
    index("code_jobs_state_idx").on(t.state, t.notBefore, t.createdAt),
    index("code_jobs_tenant_idx").on(t.tenant, t.state),
    index("code_jobs_hold_idx").on(t.holdId),
    index("code_jobs_hold2_idx").on(t.hold2Id),
    uniqueIndex("code_jobs_invocation_idx").on(t.tenant, t.invocation),
  ],
);

/** A container of Anthropic's code_execution (plan docs/code-execution-compat-plan.md S1): one code pod serving many
 *  calls, one at a time, from any worker. The pod's call token is sealed under the team's key (repo-connections.ts
 *  sealFor), bound to the team and the container. */
export const codeContainers = pgTable(
  "code_containers",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    keyId: text("key_id"),
    customer: text("customer"),
    /** The size given (name, vcpu, memGiB, diskGiB): every call in it runs and is charged on it. */
    size: jsonb("size").notNull(),
    /** live: its pod may be up (pod_name set) or not yet made; ended: nothing runs in it again. */
    state: text("state").notNull(),
    podName: text("pod_name"),
    podIp: text("pod_ip"),
    tokenSealed: text("token_sealed"),
    /** When its pod was made: past CONTAINER_POD_LIFE_S the cluster stops it, so the sweep ends the container first. */
    podAt: timestamp("pod_at", { withTimezone: true }),
    /** The last call whose idle after it is still being counted: its charge is closed (idle added, at most
     *  CONTAINER_IDLE_S) when the next call takes the container or the container ends, then its hold is settled. */
    tailJob: text("tail_job"),
    /** The job running in it now: one call at a time. */
    busyJob: text("busy_job"),
    /** When its last call ended: the idle clock, and where the next call's charge starts. */
    lastEndAt: timestamp("last_end_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [index("code_containers_tenant_idx").on(t.tenant, t.state), index("code_containers_state_idx").on(t.state, t.lastEndAt)],
);

/**
 * POST /v1/review (FOL-417): one review per caller's Idempotency-Key,
 * so a retry gets the answer it paid for and never a second model call.
 * `invocation` is bound to the key and the customer; `inputHash` refuses the
 * same key for another review. Swept after a day.
 */
export const reviewCalls = pgTable(
  "review_calls",
  {
    tenant: text("tenant").notNull(),
    invocation: text("invocation").notNull(),
    inputHash: text("input_hash").notNull(),
    /** The claim that holds the row: only it may finish or free it. */
    owner: text("owner").notNull(),
    /** running | done */
    state: text("state").notNull(),
    result: jsonb("result"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.invocation] }), index("review_calls_created_idx").on(t.createdAt)],
);

/**
 * The direct tool routes' one claim store (FOL-520; foldrun-infra docs/api-tool-endpoints-plan.md):
 * POST /v1/search, /v1/fetch, /v1/debate. A row is an invocation the gateway owns: written at the claim when the
 * caller sent an Idempotency-Key, or when the call answers 202 (a plain call that ends inside its wait writes none).
 * `first_status`/`first_body` are the first HTTP answer, kept apart from the live `state`, so a replay under the key
 * answers what the first caller got; a poll (GET /v1/<tool>/{id}) reads only a row whose first answer was a 202.
 * `hold_id` is the meter's row (model_usage) held for the call: whoever ends the row settles it from the row's
 * outcome, so a replica that died mid-call never leaves it open to be charged at its price. A running row past
 * `deadline_at` is never run again: it ends failed, outcome_unknown, and its hold is given back.
 */
export const toolCalls = pgTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    keyId: text("key_id").notNull(),
    /** The end customer (FOL-168) the call was made for; "" for none. */
    customer: text("customer").notNull().default(""),
    /** search | fetch | debate */
    tool: text("tool").notNull(),
    /** The caller's Idempotency-Key; null for a call made without one. */
    idem: text("idem"),
    /** sha256 of the tool, its input and its options: another call under the same key is a 422. */
    fingerprint: text("fingerprint").notNull(),
    /** The claim that holds the row: only it finishes it while it runs. */
    owner: text("owner").notNull(),
    /** running | succeeded | failed */
    state: text("state").notNull(),
    /** The first HTTP answer: 200 (finished inside the wait) or 202 (pollable). Null until one was sent. */
    firstStatus: integer("first_status"),
    firstBody: jsonb("first_body"),
    result: jsonb("result"),
    error: jsonb("error"),
    usage: jsonb("usage"),
    /** The meter's hold for this call (model_usage.id) and its price, settled from the row's outcome. */
    holdId: text("hold_id"),
    holdUsd: numeric("hold_usd", { precision: 14, scale: 6 }),
    holdSettled: boolean("hold_settled").notNull().default(false),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("tool_calls_idem_idx").on(t.tenant, t.keyId, t.customer, t.tool, t.idem).where(sql`${t.idem} IS NOT NULL`),
    index("tool_calls_open_idx").on(t.state, t.deadlineAt),
    index("tool_calls_expires_idx").on(t.expiresAt),
  ],
);

/** An image or PDF in a gateway call, read into text by the worker (FOL-268; owner, 25 Nov 2026: a job for the
 *  worker). The gateway may neither make nor reach the parser; the worker can. One block per row: queued by the
 *  gateway with its bytes, claimed by a worker (SKIP LOCKED), its text written back and the bytes dropped. Rows go
 *  an hour after they end (media-reads.ts). */
export const mediaReads = pgTable(
  "media_reads",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** Who asked (`gateway:<key id>`), for the logs. */
    actor: text("actor").notNull(),
    /** The file name the parser is told (image.png, document.pdf). */
    name: text("name").notNull(),
    /** The block's bytes, base64, until a worker has read them; null after. */
    data: text("data"),
    state: text("state").notNull(),
    text: text("text"),
    error: text("error"),
    worker: text("worker"),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // file_extract (FOL-519): the options the worker reads the file with
    // (null: its defaults, as for a gateway call's attached files) …
    lang: text("lang"),
    ocr: text("ocr"),
    // … and what it found: the extraction's refusal (its code and HTTP
    // status), or the parser's facts beside the text. Null from a worker
    // older than these columns.
    errorCode: text("error_code"),
    errorStatus: integer("error_status"),
    kind: text("kind"),
    format: text("format"),
    pages: integer("pages"),
    seconds: doublePrecision("seconds"),
    truncated: boolean("truncated"),
    warnings: jsonb("warnings"),
    // FOL-569: who pays for a file_extract read where extraction is charged ({who, provider}, the meter's
    // CallWho); such a row waits as `queued_paid`, for a worker that holds and charges it. Null: read free.
    charge: jsonb("charge"),
  },
  (t) => [index("media_reads_state_idx").on(t.state, t.createdAt), index("media_reads_tenant_idx").on(t.tenant, t.state)],
);

/** FOL-482: one start per request id in a project. A client makes the id
 *  before it sends a start (a cloud turn, a cloud job), so a start whose
 *  answer was lost is found, never made twice. The row is written before the
 *  run exists, with the run id chosen for it (run-requests.ts); `made` is set
 *  once the run's record is written. What the start was is kept so a reused
 *  id for another start is refused. Pruned with the runs' window. */
export const runRequests = pgTable(
  "run_requests",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    request: text("request").notNull(),
    runId: text("run_id").notNull(),
    /** The run's flow name (`adhoc:<agent>` for an agent alone). */
    flow: text("flow").notNull(),
    contextId: text("context_id"),
    test: boolean("test").notNull().default(false),
    customer: text("customer"),
    made: boolean("made").notNull().default(false),
    /** Session messages the start left waiting (they did not fit): part of
     *  its answer, so a replay says the same. */
    leftIds: jsonb("left_ids"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.request] }), index("run_requests_created_idx").on(t.createdAt)],
);


/** One model call through the gateway, as counts and words (FOL-581): what an
 *  account's own Diagnostics page and `foldrun usage --calls` read, so a bug
 *  like "the client opens a window per step" shows as parallel tool calls.
 *  NEVER a prompt, a reply, a tool's input, a URL or a result (gateway-observe.ts).
 *  Written in batches by the pod (gateway-calls.ts); pruned after
 *  GATEWAY_CALLS_KEEP_DAYS; deleted with the account. */
export const gatewayCalls = pgTable(
  "gateway_calls",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().default(now()),
    key: text("key"),
    client: text("client").notNull(),
    clientVersion: text("client_version"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    status: integer("status").notNull(),
    ms: integer("ms").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    tools: integer("tools").notNull().default(0),
    toolCalls: integer("tool_calls").notNull().default(0),
    parallelCalls: integer("parallel_calls").notNull().default(0),
    repeatedCalls: integer("repeated_calls").notNull().default(0),
    toolErrors: integer("tool_errors").notNull().default(0),
    stopReason: text("stop_reason"),
    /** Tool calls by family, e.g. {"browser":3}: closed words only. */
    families: jsonb("families"),
    /** The answer's `request-id`, and the caller's own trace id (its W3C
     *  `traceparent`), so either finds the call (FOL-510). */
    requestId: text("request_id"),
    traceId: text("trace_id"),
  },
  (t) => [index("gateway_calls_tenant_at_idx").on(t.tenant, t.at), index("gateway_calls_at_idx").on(t.at)],
);

/** A prompt that was refused or stopped (prompt-flags.ts): who, when and the
 *  category, by the provider (`source` provider) or by foldrun's own check.
 *  NEVER the prompt or a reply. Pruned after PROMPT_FLAGS_KEEP_DAYS. */
export const promptFlags = pgTable(
  "prompt_flags",
  {
    id: text("id").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().default(now()),
    tenant: text("tenant").notNull(),
    key: text("key"),
    /** Who MADE the key. On a key a team shares, not necessarily who typed the prompt. */
    person: text("person"),
    source: text("source").notNull(),
    action: text("action").notNull(),
    category: text("category").notNull(),
    client: text("client").notNull(),
    model: text("model"),
    requestId: text("request_id"),
    /** The provider's own request id: what its support asks for. */
    upstreamId: text("upstream_id"),
    /** How the check decided: the rule's version, the two scores, the checker's model
     *  version, and whether the text was shortened or machine-converted. Never the text. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
  },
  (t) => [index("prompt_flags_tenant_at_idx").on(t.tenant, t.at), index("prompt_flags_at_idx").on(t.at)],
);

/** An account's switched-on trace (FOL-581): while `until` is in the future the
 *  gateway keeps, for this account's own calls, what the model asked its tools
 *  to do (the tool name and its input, secrets masked, cut) — never a prompt,
 *  a reply's text or a tool's result. The account's admin switches it on for a
 *  few minutes; it expires by itself. */
export const gatewayTrace = pgTable("gateway_trace", {
  tenant: text("tenant").primaryKey(),
  until: timestamp("until", { withTimezone: true }).notNull(),
  startedBy: text("started_by"),
});

/** What a trace kept: one row per tool call the model made. Pruned after a day. */
export const gatewayTraceSteps = pgTable(
  "gateway_trace_steps",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().default(now()),
    callId: text("call_id").notNull(),
    client: text("client").notNull(),
    tool: text("tool").notNull(),
    input: text("input").notNull(),
  },
  (t) => [index("gateway_trace_steps_tenant_at_idx").on(t.tenant, t.at)],
);

/**
 * A project's one shared coding agent (FOL-550): the revision of its shared
 * code and the turn running now, if any. One row per project, made on first
 * use. `busy_run` is the run of the turn that holds it: one turn at a time,
 * given by a conditional write, cleared only by the write that finishes
 * that run (compare-and-set on the id), so a turn's end is counted once.
 */
export const sharedAgents = pgTable(
  "shared_agents",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    /** 0 before any code was published; +1 for each published revision. */
    revision: integer("revision").notNull().default(0),
    /** The snapshot (sha256) that holds the code at `revision`; null at 0. */
    snapshot: text("snapshot"),
    busyRun: text("busy_run"),
    busyTurn: text("busy_turn"),
    busySince: timestamp("busy_since", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
    /** When the worker's pass last tried this project's waiting turns (kickWaitingShared): it takes the least recently tried first. */
    lastKicked: timestamp("last_kicked", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace] })],
);

/**
 * The shared agent's published history (FOL-550): each turn an editor took
 * and each revision one published from their own copy. The same for every
 * member: no per-viewer field. `author` is the person's users.id; it is
 * shown as their name, never as the id.
 */
export const sharedTurns = pgTable(
  "shared_turns",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    /** `turn` (a cloud run of the agent) or `publish` (a revision sent from a person's own copy). */
    kind: text("kind").notNull(),
    author: text("author").notNull(),
    prompt: text("prompt"),
    /** waiting → running → done | failed | stopped (FOL-690: a turn sent while another runs waits, with no run_id). */
    status: text("status").notNull(),
    runId: text("run_id"),
    answer: text("answer"),
    /** The revision it started from, and the one it made (null: it made none). */
    baseRevision: integer("base_revision").notNull(),
    revision: integer("revision"),
    /** The snapshot the worker saved from the turn's tree when it ended, before the turn is finished. */
    afterSnapshot: text("after_snapshot"),
    /** Why no revision was made, in plain words. */
    note: text("note"),
    /** The caller's id for this start: a retry with it answers this turn, never a second one. */
    request: text("request"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    index("shared_turns_project_idx").on(t.tenant, t.workspace, t.createdAt),
    uniqueIndex("shared_turns_request_idx").on(t.tenant, t.workspace, t.request).where(sql`${t.request} IS NOT NULL`),
    index("shared_turns_run_idx").on(t.tenant, t.workspace, t.runId),
    /** What ended after a person last looked (FOL-688, sharedOverview). */
    index("shared_turns_ended_idx").on(t.tenant, t.workspace, t.endedAt),
    check("shared_turns_kind", sql`${t.kind} in ('turn','publish')`),
  ],
);

/**
 * Who has joined a project's shared session, and when each last looked at it
 * (FOL-688). One row per person per project: `joined_at` is set once, the
 * first time they enter it (koder, the CLI's join, their first turn), and is
 * shown to every member as "<name> joined"; `seen_at` moves forward each time
 * they read it, so "since you last looked" is the same on every computer and
 * in the dashboard. A row of a person who is no longer a member is never shown
 * (every reader checks the person's access now).
 */
export const sharedMembers = pgTable(
  "shared_members",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    /** users.id; shown as the person's name, never as the id. */
    userId: text("user_id").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    seenAt: timestamp("seen_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.workspace, t.userId] }), index("shared_members_user_idx").on(t.userId), index("shared_members_joined_idx").on(t.tenant, t.workspace, t.joinedAt)],
);

/**
 * Kept answers of reuse: steps (FOL-668): one row per key in a project. The key is a SHA-256 over everything the
 * answer depends on (core step-reuse.ts); the row names the run, step and attempt it came from, and a hit checks
 * that run still says the same. Rows older than 7 days are never used and are swept.
 */
export const stepReuse = pgTable(
  "step_reuse",
  {
    tenant: text("tenant").notNull(),
    workspace: text("workspace").notNull(),
    key: text("key").notNull(),
    runId: text("run_id").notNull(),
    step: integer("step").notNull(),
    attempt: text("attempt").notNull(),
    result: text("result").notNull(),
    resultDigest: text("result_digest").notNull(),
    conclusion: text("conclusion"),
    data: jsonb("data"),
    keptAt: timestamp("kept_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.workspace, t.key] }),
    index("step_reuse_kept_idx").on(t.keptAt),
  ],
);

/**
 * Feedback, bug reports and crash reports a client sends the foldrun team (koder first; POST /v1/feedback, 4 Dec 2026).
 * One row per report, kept with the team and the person who sent it so a credential can list what it sent (GET /v1/feedback); the
 * operator console lists every row and moves its status new → seen → closed. `actor` is the credential that sent it
 * (`user:<id>` or `key:<id>`): what a report with no person behind it (a key made by hand) is listed by. `context` is
 * the client's free-form JSON (timings, an error, a stack, turn steps), bounded at the door (16 KiB serialized).
 */
export const feedback = pgTable(
  "feedback",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    /** The person (users.id) behind the credential, as read when it was sent: for the operator, never an owner. */
    userId: text("user_id"),
    /** Their address when it was sent, for the operator: a person's id says nothing on a list. */
    person: text("person"),
    actor: text("actor").notNull(),
    kind: text("kind").notNull(),
    text: text("text"),
    client: jsonb("client").notNull(),
    context: jsonb("context"),
    requestId: text("request_id"),
    status: text("status").notNull().default("new"),
    /** When and by which operator the status last changed. */
    statusAt: timestamp("status_at", { withTimezone: true }),
    statusBy: text("status_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    index("feedback_created_idx").on(t.createdAt),
    index("feedback_actor_idx").on(t.tenant, t.actor, t.createdAt),
    check("feedback_kind_chk", sql`${t.kind} IN ('feedback', 'bug', 'crash')`),
    check("feedback_status_chk", sql`${t.status} IN ('new', 'seen', 'closed')`),
  ],
);

/**
 * Support cases (support-cases.ts, 26 Dec 2026): a member's question or problem and the answers both ways. `actor` is the
 * credential that opened it (`user:<id>` or `key:<id>`), what anyone below an admin reads their own cases by; `assignee`
 * is an operator's address. `answer_due_at` is the promised first answer, kept until a public answer sets `answered_at`.
 */
export const supportCases = pgTable(
  "support_cases",
  {
    id: text("id").primaryKey(),
    number: bigint("number", { mode: "number" }).generatedAlwaysAsIdentity({ startWith: 1001 }).unique(),
    tenant: text("tenant").notNull(),
    userId: text("user_id"),
    person: text("person"),
    actor: text("actor").notNull(),
    subject: text("subject").notNull(),
    category: text("category").notNull(),
    severity: text("severity").notNull().default("normal"),
    status: text("status").notNull().default("open"),
    lastFrom: text("last_from").notNull().default("customer"),
    assignee: text("assignee"),
    /** Since when it waits on support for an answer: what the promise is counted from. */
    waitingSince: timestamp("waiting_since", { withTimezone: true }).notNull().default(now()),
    answerDueAt: timestamp("answer_due_at", { withTimezone: true }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    solved: boolean("solved"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(now()),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    index("support_cases_tenant_idx").on(t.tenant, t.updatedAt),
    index("support_cases_status_idx").on(t.status, t.updatedAt),
    check("support_cases_severity_chk", sql`${t.severity} IN ('low', 'normal', 'high', 'urgent')`),
    check("support_cases_status_chk", sql`${t.status} IN ('open', 'pending', 'closed')`),
    check("support_cases_from_chk", sql`${t.lastFrom} IN ('customer', 'support')`),
  ],
);
export const supportMessages = pgTable(
  "support_messages",
  {
    id: text("id").primaryKey(),
    caseId: text("case_id").notNull().references(() => supportCases.id, { onDelete: "cascade" }),
    /** The order they were written in: two in one instant keep it. */
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity(),
    fromKind: text("from_kind").notNull(),
    author: text("author"),
    /** A note between operators: never read by a customer. */
    internal: boolean("internal").notNull().default(false),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  },
  (t) => [
    index("support_messages_case_idx").on(t.caseId, t.position),
    check("support_messages_from_chk", sql`${t.fromKind} IN ('customer', 'support')`),
    check("support_messages_internal_chk", sql`NOT ${t.internal} OR ${t.fromKind} = 'support'`),
  ],
);
const bytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
/** A message's files, at most three of 2 MB, kept beside it so they are deleted with it. */
export const supportFiles = pgTable(
  "support_files",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id").notNull().references(() => supportMessages.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    type: text("type").notNull(),
    size: integer("size").notNull(),
    data: bytes("data").notNull(),
  },
  (t) => [uniqueIndex("support_files_message_idx").on(t.messageId, t.position)],
);

export type BatchCounts = { processing: number; succeeded: number; errored: number; canceled: number; expired: number };
export const messageBatches = pgTable("message_batches", {
  id: text("id").primaryKey(),
  tenant: text("tenant").notNull(),
  keyId: text("key_id").notNull(),
  customer: text("customer"),
  apiVersion: text("api_version"),
  search: text("search"),
  headers: jsonb("headers").$type<Record<string, string>>().notNull(),
  status: text("status").$type<"in_progress" | "canceling" | "ended">().notNull(),
  counts: jsonb("counts").$type<BatchCounts>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull().default(sql`now() + interval '24 hours'`),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  cancelInitiatedAt: timestamp("cancel_initiated_at", { withTimezone: true }),
  purged: boolean("purged").notNull().default(false),
}, (t) => [
  index("message_batches_list_idx").on(t.tenant, t.createdAt, t.id),
  index("message_batches_active_idx").on(t.tenant, t.expiresAt).where(sql`${t.status} <> 'ended'`),
  index("message_batches_retention_idx").on(t.createdAt).where(sql`NOT ${t.purged}`),
]);

export const messageBatchRequests = pgTable("message_batch_requests", {
  batchId: text("batch_id").notNull().references(() => messageBatches.id, { onDelete: "cascade" }),
  customId: text("custom_id").notNull(),
  params: jsonb("params").notNull(),
  toolExtras: jsonb("tool_extras").$type<[string, Record<string, unknown>][] | string>(),
  busyRetries: integer("busy_retries").notNull().default(0),
  state: text("state").notNull(),
  result: jsonb("result"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  retryAt: timestamp("retry_at", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  attempt: text("attempt"),
  heartbeat: timestamp("heartbeat", { withTimezone: true }),
  continuation: jsonb("continuation").$type<import("./server-tools.ts").ToolContinuation | string>(),
  loginUsage: jsonb("login_usage").$type<import("./message-batches.ts").BatchLoginUse[]>(),
}, (t) => [
  primaryKey({ columns: [t.batchId, t.customId] }),
  index("message_batch_pending_idx").on(t.batchId, t.customId, t.retryAt).where(sql`${t.state} = 'pending'`),
  index("message_batch_running_idx").on(t.attempt, t.heartbeat).where(sql`${t.state} = 'running'`),
]);

// Independent of result retention and batch deletion. The usage and its decision
// are removed together once the login pool has committed settlement.
export const messageBatchLoginSettlements = pgTable("message_batch_login_settlements", {
  attempt: text("attempt").primaryKey(),
  uses: jsonb("uses").$type<import("./message-batches.ts").BatchLoginUse[]>().notNull(),
  billable: boolean("billable").notNull(),
  retryAt: timestamp("retry_at", { withTimezone: true }).notNull().default(now()),
}, t => [index("message_batch_login_due_idx").on(t.retryAt)]);

// Consent records outlive the source project. The partial index serializes
// active offers across web replicas and leaves past receipts readable.
export const projectMoves = pgTable("project_moves", {
  id: text("id").primaryKey(),
  source: text("source").notNull(),
  project: text("project").notNull(),
  target: text("target"),
  status: text("status").notNull(),
  revision: integer("revision").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  pending: boolean("pending").notNull(),
  reservedName: text("reserved_name"),
  detail: jsonb("detail").notNull(),
}, (t) => [
  uniqueIndex("project_moves_reservation").on(t.target, t.reservedName).where(sql`${t.status} = 'moving'`),
  uniqueIndex("project_moves_active").on(t.source, t.project)
    .where(sql`${t.status} IN ('requested', 'awaiting_name_confirmation', 'accepted')`),
  uniqueIndex("project_moves_active_execution").on(t.source, t.project)
    .where(sql`${t.status} IN ('requested', 'awaiting_name_confirmation', 'accepted', 'moving')`),
  index("project_moves_tombstone").on(t.source, t.project).where(sql`${t.status} = 'moved'`),
  index("project_moves_outgoing").on(t.source, t.id),
  index("project_moves_incoming").on(t.target, t.id),
  index("project_moves_pending").on(t.id).where(sql`${t.pending}`),
]);

/** A push is recorded once for each linked project in the same transaction as its delivery. */
export const repoPushJobs = pgTable("repo_push_jobs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  tenant: text("tenant").notNull(),
  project: text("project").notNull(),
  connectionId: text("connection_id").notNull(),
  provider: text("provider").notNull(),
  repoId: text("repo_id").notNull(),
  repo: text("repo").notNull(),
  branch: text("branch").notNull(),
  folder: text("folder").notNull(),
  linkedAt: text("linked_at").notNull(),
  sha: text("sha").notNull(),
  pusher: text("pusher").notNull(),
  delivery: text("delivery").notNull(),
  manual: boolean("manual").notNull().default(false),
  providerCheckId: text("provider_check_id"),
  confirmedRemoved: jsonb("confirmed_removed").$type<string[]>(),
  status: text("status").notNull().default("queued"),
  reason: text("reason"),
  waitingSince: timestamp("waiting_since", { withTimezone: true }),
  retryAt: timestamp("retry_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(now()),
}, t => [
  uniqueIndex("repo_push_delivery_project").on(t.delivery, t.tenant, t.project).where(sql`NOT ${t.manual}`),
  index("repo_push_queue").on(t.status, t.id),
  index("repo_push_project").on(t.tenant, t.project, t.id),
]);

export const gitlabRepoHooks = pgTable("gitlab_repo_hooks", {
  id: text("id").primaryKey(),
  tenant: text("tenant").notNull(),
  connectionId: text("connection_id").notNull(),
  repoId: text("repo_id").notNull(),
  hookId: text("hook_id").notNull(),
  sealed: text("sealed").notNull(),
}, t => [uniqueIndex("gitlab_repo_hooks_repo").on(t.connectionId, t.repoId)]);

/** The tenant is the routing name. Only the generated repository id appears in object keys. */
export const organizationRepos = pgTable("organization_repos", {
  id: text("id").primaryKey(),
  tenant: text("tenant").notNull().unique(),
  generation: bigint("generation", { mode: "number" }).notNull().default(0),
  mainSha: text("main_sha"),
  bundleVersion: text("bundle_version"),
  bytes: integer("bytes").notNull().default(0),
});

export const organizationRepoOutbox = pgTable("organization_repo_outbox", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  tenant: text("tenant").notNull(),
  project: text("project").notNull(),
  revision: text("revision").notNull().unique(),
  author: text("author").notNull(),
}, t => [index("organization_repo_outbox_tenant").on(t.tenant, t.id)]);

/** An operator-confirmed deletion, present until cleanup has completed. */
export const organizationDeletions = pgTable("organization_deletions", {
  tenant: text("tenant").primaryKey(),
  actor: text("actor").notNull(),
  phase: text("phase").notNull(),
  report: jsonb("report"),
});

// One atomic Ohio inventory. Approvals live separately in versioned settings.
export const bedrockInventory = pgTable("bedrock_inventory", {
  singleton: boolean("singleton").primaryKey(),
  snapshot: jsonb("snapshot").$type<import("./bedrock-catalogue.ts").Inventory>().notNull(),
});
