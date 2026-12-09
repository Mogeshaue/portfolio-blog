---
title: "Autoscaling Didn't Save Us: Sessions, Hidden State, and 3 Million Notifications on Azure App Service"
summary: "How scale-out really works on Azure App Service, what happens to a user's session when the next request lands on a different server, and why a notification table with 3 million rows kept crashing a production app that had autoscaling turned on."
date: "2026-07-14"
tags: ["azure", "app-service", "scaling", "databases", "nodejs", "performance", "incident-review"]
draft: false
---

`Azure App Service` · `Azure SQL` · `Node.js` · `Express` · `Prisma` · `Server-Sent Events` · `Performance` · `Incident review`

---

> **TL;DR**
>
> - Azure App Service runs your app as several identical instances behind a load balancer. Any request can land on any instance, so **anything kept in a process's memory belongs to one instance only.**
> - Our login sessions kept working after scale-out because they're stored in the database. Two other things didn't: the OAuth PKCE verifier and the live-update (SSE) connections.
> - A notification table that grew to about 3 million rows turned every live event into a burst of slow queries. The database hit 100% CPU, the connection pool ran out, and the Node process crashed. In one 30-day window, every large inventory batch (5 of 5) took the app down.
> - More instances couldn't fix it. They all share one database, and every extra instance adds more load to it.
> - Three changes fixed it. The app now survives database errors, the bell no longer re-fetches in every open tab on each event, and the tables have indexes that match the queries. On a copy of production data, the bell query went from **10.8 s to 0.34 s**.

---

## 1. The setup

I work on an internal ordering platform for a healthcare organization. It's a TypeScript monolith (Express + Prisma) with a React front end, deployed as one container to Azure App Service, with Azure SQL Database behind it.

[![Diagram: 1. The setup](/diagrams/scaling-a-monolith-on-azure/01-1-the-setup.svg)](/diagrams/scaling-a-monolith-on-azure/01-1-the-setup.svg)

| Piece | Choice |
|---|---|
| Compute | App Service, Premium v3 (P1v3: 2 vCPU, 8 GB) |
| Scaling | **Automatic scaling**: 1 always-ready instance, 1 prewarmed, maximum burst of 3 |
| Session affinity (ARR affinity) | **Off** |
| Health check | `/health` |
| Database | Azure SQL Database, General Purpose, 2 vCores |
| Real-time updates | Server-Sent Events (SSE) for live orders and notifications |
| Background work | A job queue stored in a database table, worked by the same process |

One codebase, one deployable, one database. To scale it, you run more copies.

---

## 2. How scaling works on App Service

### Scale up vs. scale out

| | Scale **up** (vertical) | Scale **out** (horizontal) |
|---|---|---|
| What changes | A bigger instance (more CPU and RAM) | More instances of the same size |
| Changes needed in the app | None | Requests must work no matter which instance gets them |
| Disruption | The app restarts on the new tier | None: new instances join the pool |
| Ceiling | The largest SKU | The plan's maximum instance count |
| Fixes a slow database? | No | No, and it can make it worse (section 6) |

### Two ways to scale out automatically

App Service has two different autoscaling features, and they're easy to mix up:

| | Rule-based autoscale (Azure Monitor) | Automatic scaling (what we use) |
|---|---|---|
| Who decides | You write rules, e.g. "CPU > 70% for 10 min: add 1" | The platform, based on HTTP traffic |
| What you configure | Metrics, thresholds, cooldowns, schedules | Always-ready instances, prewarmed instances, maximum burst |
| Reaction time | Minutes (metric window plus cooldown) | Usually faster, because a prewarmed instance is already booted |
| Good for | Predictable load, CPU- or memory-bound apps | Spiky web traffic |
| Watch out for | Flapping, or rules on the wrong metric | It reacts to *requests*, not to what your database is doing |

Our settings mean:

```text
Always-ready instances : 1   one instance always serves traffic
Prewarmed instances    : 1   one extra instance is booted and waiting, so scale-out skips the cold start
Maximum burst          : 3   never more than 3 instances
```

[![Diagram: Two ways to scale out automatically](/diagrams/scaling-a-monolith-on-azure/02-two-ways-to-scale-out-automatically.svg)](/diagrams/scaling-a-monolith-on-azure/02-two-ways-to-scale-out-automatically.svg)

### Did it ever actually scale?

I wanted to know whether the scale-out path really ran in production. I grouped 60 days of request telemetry in Application Insights into 5-minute windows and counted distinct instance IDs in each:

```kusto
requests
| where timestamp > ago(60d)
| summarize instances = dcount(cloud_RoleInstance) by bin(timestamp, 5m)
| where instances > 1
| count
```

**939 of 17,217 windows (about 5.5%) were served by more than one instance.** On busy days it held 2–3 instances for 8–10 hours. A few of those windows are only a crashed container overlapping with its replacement (more on crashes in section 5), but most are real scale-out.

So scale-out was happening in production, which made one question urgent.

---

## 3. "The user logged in on instance A, but the next request went to instance B"

Here is the classic failure, with sessions kept in process memory (Express's default `MemoryStore` works this way):

[![Diagram: 3. "The user logged in on instance A, but the next request went to instance B"](/diagrams/scaling-a-monolith-on-azure/03-3-the-user-logged-in-on-instance-a-but-the-next.svg)](/diagrams/scaling-a-monolith-on-azure/03-3-the-user-logged-in-on-instance-a-but-the-next.svg)

The user is logged in on one instance only. There are three standard ways out.

### Option 1: Sticky sessions (ARR affinity)

App Service can pin each browser to one instance with an `ARRAffinity` cookie. It's a single toggle and it works, but:

- **It hides the problem.** When an instance goes away (scale-in, restart, platform maintenance), every session on it goes with it.
- **Load spreads unevenly.** Users who arrived before a scale-out stay pinned to the old instance, so the new one mostly gets new visitors.
- **Only browsers carry the cookie.** Webhooks and server-to-server calls get no affinity.

### Option 2: A shared session store

Keep sessions somewhere every instance can reach, such as Redis or the database you already have. The cookie carries only an ID.

### Option 3: Stateless tokens (JWT)

Put the user's claims in a signed token, so any instance can verify it without a lookup. The catch is that you can't revoke a token before it expires unless you add a denylist, and a denylist is a shared store again.

| | Sticky sessions | Shared store (DB or Redis) | Stateless JWT |
|---|---|---|---|
| Survives losing an instance | ❌ | ✅ | ✅ |
| Spreads load evenly | ❌ | ✅ | ✅ |
| Revokes access instantly | ✅ | ✅ | ❌ needs a denylist |
| Cost per request | None | One or more lookups | A signature check |
| Extra infrastructure | None | Redis, or none if you use the DB | None |

### What we chose: server-side sessions in SQL

We went with option 2 and used the database we already had. This is a healthcare system: when an admin deactivates a user, that user must lose access on their very next request. A JWT can't promise that until it expires.

[![Diagram: What we chose: server-side sessions in SQL](/diagrams/scaling-a-monolith-on-azure/04-what-we-chose-server-side-sessions-in-sql.svg)](/diagrams/scaling-a-monolith-on-azure/04-what-we-chose-server-side-sessions-in-sql.svg)

The cookie value is `<sessionId>.<HMAC-SHA256(sessionId)>`. The signature lets any instance reject a forged cookie before it touches the database:

```ts
export function getSessionIdFromCookie(req: Request): string | null {
  const raw: unknown = req.cookies?.[COOKIE_NAME];
  if (typeof raw !== 'string') return null;

  const dot = raw.lastIndexOf('.');
  if (dot === -1) return null;

  const sessionId = raw.slice(0, dot);
  const given = Buffer.from(raw.slice(dot + 1));
  const expected = Buffer.from(sign(sessionId)); // HMAC-SHA256 keyed with SESSION_SECRET

  // Constant-time comparison, so response timing doesn't leak the signature
  if (given.length !== expected.length) return null;
  return crypto.timingSafeEqual(given, expected) ? sessionId : null;
}
```

Every instance reads the same `SESSION_SECRET` from App Service configuration, so every instance can verify every cookie. Each request costs two small indexed queries (the session, then the user with roles). We accept that cost in exchange for instant revocation.

**So in our app, a request landing on another instance changes nothing for the session.** That's why ARR affinity is off.

Sessions weren't the only state, though.

---

## 4. The state you forgot was state

Before you scale out, list everything a process keeps in memory. Here's ours:

| State | Where it lived | Safe across instances? |
|---|---|---|
| Login sessions | SQL table | ✅ |
| Background job queue | SQL table. A worker claims a job with a conditional `UPDATE … WHERE status = 'PENDING'` and checks the row count | ✅ only one instance can win a claim |
| Daily scheduled jobs | SQL, with an idempotency key | ✅ runs once a day, however many instances are up |
| **OAuth PKCE verifier** | **In-memory `Map`** | ❌ |
| **SSE client connections** | **In-memory `Map`** | ❌ by nature |
| Database connection pool | One per process | ⚠️ multiplies with the instance count |

### Gotcha 1: the SSO login round-trip

Sign-in uses Entra ID (Azure AD) with the Authorization Code flow plus PKCE. The server creates a random `code_verifier`, sends its hash to Entra ID, and must present the original verifier when the user comes back. We kept the verifier in a `Map` on the instance that started the login:

[![Diagram: Gotcha 1: the SSO login round-trip](/diagrams/scaling-a-monolith-on-azure/05-gotcha-1-the-sso-login-round-trip.svg)](/diagrams/scaling-a-monolith-on-azure/05-gotcha-1-the-sso-login-round-trip.svg)

With one instance this always works. With two or three, it fails whenever the callback lands on a different instance from the one that started the login.

The production data fits that. There were 96 of these errors in 60 days, and 13 of them happened during the 5.5% of the time when more than one instance was serving. Per 5-minute window, that's about **2.7× the error rate** of single-instance time. That alone doesn't prove it: busy periods have more logins, and a crash also empties the map. But it's the pattern you'd expect.

**The planned fix:** keep the verifier with the browser instead of the server. Encrypt it into a short-lived, HttpOnly cookie when the login starts, and the browser brings it back to whichever instance handles the callback:

```ts
res.cookie('sso_pkce', encrypt(JSON.stringify({ state, verifier })), {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',          // not 'strict': the callback is a cross-site redirect from Entra ID
  maxAge: 10 * 60 * 1000,   // 10 minutes is plenty for a login
  path: '/auth/callback',
});
```

Note the `sameSite: 'lax'`. Browsers don't send a `Strict` cookie on the cross-site redirect back from the identity provider. If you use `response_mode=form_post`, the callback is a cross-site POST, and you'd need `None`.

### Gotcha 2: live updates only reach clients on the same instance

An SSE stream is a long-lived HTTP response. Each browser tab holds one open connection to whichever instance accepted it, and that instance tracks it in a local `Map`. Suppose an ERP webhook lands on instance A and creates a notification. A loops over **its own** clients:

[![Diagram: Gotcha 2: live updates only reach clients on the same instance (1 of 2)](/diagrams/scaling-a-monolith-on-azure/06-gotcha-2-live-updates-only-reach-clients-on-the.svg)](/diagrams/scaling-a-monolith-on-azure/06-gotcha-2-live-updates-only-reach-clients-on-the.svg)

The fixes, from most infrastructure to least:

| Approach | How it works | Trade-off |
|---|---|---|
| Managed real-time service (Azure Web PubSub, Azure SignalR Service) | Clients connect to the service, and any instance publishes to it | A new service and SDK, but the most scalable |
| Pub/sub backplane (Redis pub/sub, a Service Bus topic) | The publisher sends once. Every instance subscribes and re-broadcasts to its own clients | One more moving part, small code change |
| Periodic resync | Clients re-fetch every few minutes, so missed events catch up | Updates can arrive late, but nothing new to run |

[![Diagram: Gotcha 2: live updates only reach clients on the same instance (2 of 2)](/diagrams/scaling-a-monolith-on-azure/07-gotcha-2-live-updates-only-reach-clients-on-the.svg)](/diagrams/scaling-a-monolith-on-azure/07-gotcha-2-live-updates-only-reach-clients-on-the.svg)

Today we use the third approach. The bell re-syncs every 10 minutes while the tab is visible, and every SSE reconnect triggers a refetch, which limits how stale a tab can get. If scale-out becomes the normal state, a backplane is the real fix.

### Gotcha 3: connection pools multiply

Each instance has its own connection pool. Three instances with 10 connections each is 30 connections against one database. Our 2-vCore database could handle that many connections. The trouble was the queries running on them, which is the next section.

---

## 5. The incident: 3 million notifications and a crash loop

### How notifications were stored

The design was fan-out on write: one `notifications` row per event, plus one `user_notifications` row for each user who should see it.

[![Diagram: How notifications were stored](/diagrams/scaling-a-monolith-on-azure/08-how-notifications-were-stored.svg)](/diagrams/scaling-a-monolith-on-azure/08-how-notifications-were-stored.svg)

| Fact | Value |
|---|---|
| `notifications` rows | ~72,000 |
| `user_notifications` rows | **~3.0 million** (about 40 recipients per event) |
| Growth | ~28,000 rows a day (33–45k on weekdays), about 1 GB a month |
| Never read | 86% |
| Ever dismissed | 0 |
| Heaviest users | ~39,000 rows each |

### The chain reaction

Every notification was also pushed over SSE. The bell component in every open tab reacted by re-fetching everything: the list, a `COUNT(*)` for paging, and an unread count grouped by type. Each of those scanned a user's slice of a 3-million-row table without an index that matched the query.

Then the ERP system sent a large inventory batch: **one HTTP request carrying about 100 stock events.**

[![Diagram: The chain reaction](/diagrams/scaling-a-monolith-on-azure/09-the-chain-reaction.svg)](/diagrams/scaling-a-monolith-on-azure/09-the-chain-reaction.svg)

The last arrow is what made it a loop: the restart caused a reconnect storm that pushed the database straight back to 100%.

### The evidence

| Signal | What it showed |
|---|---|
| Query Store (SQL) | The bell's queries used **72%** of database CPU |
| Request logs, 14 days | 56,254 bell refreshes vs. 2,736 app loads: **~95%** of refreshes came from SSE events, not from people |
| CPU spikes | In 130 of the 131 minutes where peak CPU reached 90% or more, there were 10+ bell requests in that minute or the one before |
| Average CPU | **3.1%**. The database wasn't undersized. It was being hit in short bursts |
| Crashes | 5 of 5 large ERP batches in 30 days crashed the app. Small batches never did |
| Connection pools | Four separate `PrismaClient` instances with 3 connections each: 12 connections shared by everything |
| What users saw vs. what we logged | In one restart minute the platform returned 529 errors. Application Insights recorded **0**, because the app wasn't running to log them |

The last row taught me something. **Monitor the platform's `Http5xx` metric as well as your app's own telemetry.** While the process is down, it can't report its own failures.

### A bonus outage: the database restarted

In the same month, Azure SQL had a platform-initiated restart. It was an unplanned event on Azure's side, nothing we did, and the database was unreachable for about 10 minutes. The app took the same path: no database, the auth middleware threw, the rejection went unhandled, and the process exited. Containers crash-restarted 19 times until the database came back.

The code fix for that crash was **already merged, but the running build had been deployed before the merge.** That's two lessons. Your app has to survive its database going away, and merged is not the same as deployed, so check what's actually running.

---

## 6. Why autoscaling didn't help

This is what I most wanted to understand. Automatic scaling was on, and the app still went down.

[![Diagram: 6. Why autoscaling didn't help](/diagrams/scaling-a-monolith-on-azure/10-6-why-autoscaling-didnt-help.svg)](/diagrams/scaling-a-monolith-on-azure/10-6-why-autoscaling-didnt-help.svg)

1. **The bottleneck was shared.** Every instance queries the same database, so a slow query is just as slow from any of them.
2. **More instances add load.** Each new instance brings its own connection pool and its own SSE clients that re-fetch. Scaling out would have added load to the part that was already failing.
3. **It was too fast.** The crash came about a minute after the batch arrived, sooner than scale-out could start to help.
4. **The trigger was a single request.** Automatic scaling watches HTTP traffic, and one webhook carrying 100 events doesn't look like a spike. The load came from the fan-out after it.
5. **A crash isn't a capacity signal.** A health check can take a broken instance out of rotation, but with one instance serving there's nowhere else to send traffic.

> **Autoscaling adds copies of your app. It does nothing for a dependency they all share, and when that dependency is the bottleneck, more copies make it worse.**

---

## 7. The fixes

These are in the order that stopped the damage soonest.

### Fix 1: A slow database must not kill the process

Express 4 doesn't catch a rejected promise from `async` middleware. A pool timeout inside `requireAuth` became an `unhandledRejection`, and our handler for that called `process.exit(1)`.

```ts
export const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const sessionId = getSessionIdFromCookie(req);
  if (sessionId === null) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  let user: SessionUser | null;
  try {
    user = await authService.validateSession(sessionId);
  } catch (error) {
    // Pass DB errors to the error handler: this request fails, the server lives
    next(error);
    return;
  }
  // ...attach req.user and continue
};
```

```ts
process.on('unhandledRejection', (reason: unknown) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  logger.error('Unhandled rejection', error);
  trackException(error); // reported to Application Insights and alerted on
  // No process.exit(): one failed request shouldn't take everyone else down
});
```

We also replaced the four `PrismaClient` instances with one shared client, so there's one pool of 10 instead of four pools of 3, with pool size and timeout set from config.

> Some people argue a process should always crash on an unknown error. That's right when memory might be corrupted. A database timeout isn't that kind of error. We log and alert on every unhandled rejection so they can't hide.

### Fix 2: Push the data, not "please re-fetch"

Before, an event told every tab "something changed," and every tab ran three queries. Now the event carries everything the bell needs, goes only to users who actually received the notification, and the client adds it to its cache.

[![Diagram: Fix 2: Push the data, not "please re-fetch"](/diagrams/scaling-a-monolith-on-azure/11-fix-2-push-the-data-not-please-re-fetch.svg)](/diagrams/scaling-a-monolith-on-azure/11-fix-2-push-the-data-not-please-re-fetch.svg)

On the client (React + TanStack Query):

```ts
const handleSseNotification = (event: SseNotificationEvent): void => {
  const item = itemFromEvent(event);
  const current = queryClient.getQueryData<NotificationPage>(BELL_LIST_KEY);
  const alreadyShown = current?.data.some((n) => n.id === item.id) ?? false;
  if (alreadyShown) return; // SSE can deliver twice after a reconnect

  // Newest item on top, keep the 10 the dropdown shows
  queryClient.setQueryData<NotificationPage>(BELL_LIST_KEY, (old) =>
    old ? { ...old, data: [item, ...old.data].slice(0, 10) } : old
  );
  // One more unread
  queryClient.setQueryData<UnreadCount>(UNREAD_COUNT_KEY, (old) =>
    old ? { ...old, count: old.count + 1 } : old
  );
};
```

We also cut two pieces of wasted work:

- The bell sends `includeTotal=false`, so the server skips `COUNT(*)`. The dropdown doesn't show page numbers.
- The unread count stops counting at 100. The badge shows "99+", so counting to 21,000 is wasted work.

### Fix 3: Indexes that match the queries

```sql
-- "My unread, not-dismissed notifications": one index range read
CREATE NONCLUSTERED INDEX ix_user_notifications_bell
    ON dbo.user_notifications (user_id, read_at, dismissed_at, notification_id)
    WITH (ONLINE = ON);

-- Newest-first paging over notifications
CREATE NONCLUSTERED INDEX ix_notifications_created_at
    ON dbo.notifications (created_at)
    WITH (ONLINE = ON);
```

Why this column order: `user_id` is an equality match. `read_at IS NULL` and `dismissed_at IS NULL` can also be seeked, like equality. `notification_id` comes last, so the join to `notifications` reads it straight from the index. A third index of the same kind covers the dashboard's order counts by status.

How the migration was written:

- **`ONLINE = ON`** keeps the table readable and writable while the index builds.
- **Create before drop.** Prisma's generated SQL dropped the old index first and built the new one offline, so I wrote the migration by hand.
- **Idempotent.** Every step is wrapped in `IF NOT EXISTS`, so a rerun after a failure is safe.
- **No wrapping transaction**, because it would hold every index build open until the last one finished.

---

## 8. Results

These were measured on a staging environment running against a copy of production data. The staging database is a much smaller tier (10 DTU), so the same problems show up at lower load.

[![Diagram: 8. Results](/diagrams/scaling-a-monolith-on-azure/12-8-results.svg)](/diagrams/scaling-a-monolith-on-azure/12-8-results.svg)

| Scenario | Before | After |
|---|---|---|
| Bell list query | 10.8 s | **0.34 s** |
| "View all" page | 32.8 s | **0.41 s** |
| 50-event ERP burst: database CPU | 100% for 21 minutes | **30% peak** |
| 50-event ERP burst: errors | Pool timeouts and 500s | **0** |
| 20-user soak test\*: database CPU | 100% for 32 minutes | **39% average** |
| 20-user soak test\*: server errors | 15% of requests | **0** (median response 0.59 s) |
| Process crash under overload | Yes | **No** |

\* The soak test simulated 20 users, an ERP batch every 5 minutes, and an app restart. Its "before" run already had the new bell (Fix 2). The load left at that point came from the unindexed list query and the dashboard counts, which Fix 3 removed.

The tests also turned up one more bug. Under extreme load, a loop that inserted one `user_notifications` row per recipient ran past its transaction timeout and lost notifications. It's being replaced with a single batched insert.

---

## 9. What's next

- **Retention.** About 63% of `user_notifications` rows are old enough to delete. A daily job will keep the table from growing back to millions of rows.
- **PKCE verifier in a cookie**, so the SSO login works no matter which instance handles the callback.
- **An SSE backplane** (Redis pub/sub or Azure Web PubSub) if running several instances becomes the normal state.
- **Batched inserts** for notification fan-out.

---

## 10. Checklist: before you turn on scale-out for a monolith

- [ ] Search for in-process state: `new Map(`, module-level caches, `setInterval`, in-memory rate limiters, files written to local disk.
- [ ] Store sessions in a shared store or use stateless tokens. Sticky sessions hide the problem.
- [ ] Keep OAuth `state`, PKCE and nonce values in a cookie or a shared store.
- [ ] Give real-time connections (SSE or WebSockets) a backplane, or make clients re-sync.
- [ ] Make background workers claim work atomically (a conditional `UPDATE` or a lease), and make job handlers idempotent.
- [ ] Make sure scheduled jobs run once across all instances (an idempotency key or a lock).
- [ ] Check that instances × pool size fits your database's limits, and know which queries use most of its CPU.
- [ ] Set a health check path, and shut down gracefully on `SIGTERM`.
- [ ] Make sure a failed dependency fails one request, not the whole process.
- [ ] Load-test with production-sized data. 3,000 rows and 3,000,000 rows behave like different systems.
- [ ] Alert on the platform's 5xx metric, not only on your app's telemetry.

---

## Takeaways

1. **Horizontal scaling is a property of your code, not a setting.** The Azure toggle is easy. The real work is finding every piece of state kept in memory.
2. **Put sessions where every instance can see them.** For us that was the database we already had, which also gave us instant revocation.
3. **Autoscaling scales the stateless tier. Your database is the stateful tier.** When the database is the bottleneck, more app instances add load to it.
4. **Averages hide bursts.** Our database averaged 3% CPU and still hit 100% in spikes. Look at the per-minute maximum and what lines up with it.
5. **Push data, not "go re-fetch."** One event × every open tab × three queries is a multiplier you only notice once the table is large.
6. **Indexes have to match the query.** A composite index matching `user_id = ? AND read_at IS NULL AND dismissed_at IS NULL` took a 10.8 s query to 0.34 s.
7. **Survive your dependencies.** A slow or missing database should cost you some requests, not the process.

---

*Stack: Azure App Service (Linux container, Premium v3) · Azure SQL Database · Node.js · Express 4 · Prisma 5 · React 19 · TanStack Query · Server-Sent Events · Application Insights (OpenTelemetry)*
