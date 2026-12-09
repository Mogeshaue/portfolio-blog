---
title: "Redis From Zero: Memory, Data Structures, Indexes and Scaling"
summary: "What Redis is, how it uses memory, how to build your own indexes in it, and how it scales, told through the bug that made us learn it properly."
date: "2026-09-22"
tags: ["redis", "databases", "caching", "indexing", "scaling", "azure"]
draft: false
---

> **Who this is for:** developers who have used Redis as "that fast cache thing" but never looked inside.\
> **Reading time:** about 25 minutes, plus a 15-minute hands-on section you can run on your laptop.\
> **What you'll learn:** what Redis really is and why it's fast, how it uses (and runs out of) memory, which data structure to pick for which job, how to build an index when Redis has no `WHERE` clause, and how scaling works: scale up, scale out, shards, hash slots and replicas.

---

## The bug: "Call history: 50"

Our voice agent console has a Calls page. It shows calls happening right now ("Live") and calls that have finished ("History"). Someone noticed that History **always said 50**. Not 49, not 51. Fifty.

Then it got weirder. During a live call, History dropped to **49**. When the call ended, it went back to **50**.

Here's what the code was doing:

1. The endpoint asked Redis for **every** key matching `session:*` (every call session ever stored).
2. It loaded them, kept the **first 50**, and reported `total_count = 50`, the length of the page, not the real total.
3. The frontend split those 50 into "live" and "history" by counting the array. One live call meant 49 left for history.

So the count was wrong, and the endpoint also got slower with every call ever made, because it read *everything* to show 50 rows.

The fix was to build a proper **index** in Redis. To understand that fix, and to avoid the next bug, we need to start from what Redis actually is.

---

## Part 1: What Redis is

**Redis is an in-memory data structure server.** Your app connects over the network and sends commands like `SET`, `GET`, `HSET` or `ZADD`. Redis stores everything in **RAM**.

A good picture: your main database is a filing cabinet down the hall. It's big and durable, but every trip takes time. Redis is the whiteboard next to your desk. It's small and quick to read, and if the power goes out it may be wiped (unless you take photos of it, which is what persistence is, coming up).

[![Diagram: Part 1: What Redis is](/diagrams/02-redis-memory-indexing-scaling/01-part-1-what-redis-is.svg)](/diagrams/02-redis-memory-indexing-scaling/01-part-1-what-redis-is.svg)

### Why it's fast

- **RAM, not disk.** Reading memory is orders of magnitude faster than reading disk.
- **Simple commands on smart structures.** Most commands do one small, well-defined thing, with known costs (more on "Big O" below).
- **One command at a time.** A Redis process runs commands one after another on a single main thread. There are no locks to fight over, and each command is atomic: nobody else's command runs in the middle of yours. (Newer versions use extra threads for network I/O, but commands still run one at a time.)

That last point has a flip side: **one slow command blocks everybody.** A command that walks a million keys makes every other client wait. Keep that in mind; it's the heart of our bug.

### What people use it for

| Use | Example |
|---|---|
| Cache | Store a database result for 5 minutes |
| Session store | A live call's state and transcript while it's happening |
| Rate limiting | Count requests per user per minute |
| Leaderboards and timelines | Sorted sets ordered by score or time |
| Queues and streams | Hand work between services |
| Locks | "Only one replica runs the nightly job" |
| Pub/sub | Push live updates to dashboards |

In our system, Redis holds each call's live session (`session:<id>`), and now the call index.

---

## Part 2: How Redis uses memory

### 2.1 Everything lives in RAM

Your whole dataset has to fit in memory, plus overhead. That overhead is real. Every key carries tens of bytes of bookkeeping before you even count its value. A million tiny keys can use far more memory than the raw data suggests.

Redis fights this with **compact encodings**. A small hash or sorted set is stored as one tightly packed block (a "listpack"). Once it grows past a threshold (by default 128 entries, or a value over 64 bytes), Redis converts it to a faster but bigger structure (a hash table, or a skiplist plus a hash table for sorted sets). That's one reason "many small hashes" is a memory-friendly pattern.

You can see this yourself:

```text
MEMORY USAGE call_summary:abc123      → bytes used by one key
OBJECT ENCODING calls:history         → "listpack" or "skiplist"
INFO memory                           → used_memory, maxmemory, fragmentation, ...
```

### 2.2 What happens when memory is full

You set a ceiling called **`maxmemory`**. (Managed services such as Azure Managed Redis set it for you, based on the size you buy.) When Redis reaches it, the **eviction policy** decides what happens next:

| Policy | When memory is full... |
|---|---|
| `noeviction` | Refuse writes with an out-of-memory error. Reads still work. |
| `allkeys-lru` | Delete the least recently used key, any key. |
| `allkeys-lfu` | Delete the least frequently used key, any key. |
| `volatile-lru` | Delete the least recently used key **among keys that have a TTL**. |
| `volatile-lfu` | Same, least frequently used, among keys with a TTL. |
| `volatile-ttl` | Delete the key with a TTL that expires soonest. |
| `allkeys-random` / `volatile-random` | Delete a random key (from all keys / keys with a TTL). |

[![Diagram: 2.2 What happens when memory is full](/diagrams/02-redis-memory-indexing-scaling/02-2-2-what-happens-when-memory-is-full.svg)](/diagrams/02-redis-memory-indexing-scaling/02-2-2-what-happens-when-memory-is-full.svg)

Our caches use **`volatile-lru`**, which is also the default on Azure Managed Redis. That has a consequence people miss:

- Keys **with** a TTL can disappear early under memory pressure, even before their TTL ends.
- Keys **without** a TTL are **never** evicted. If they grow forever, you eventually hit "out of memory".

We designed the call index with that in mind: its keys deliberately have **no TTL**, so Redis never quietly deletes half an index. The price is that we have to keep them bounded ourselves, with a retention job. That's a trade-off you choose on purpose, not one you discover in production.

### 2.3 TTLs and expiry

You can give any key a **TTL** (`EXPIRE key 300`, or `SET key value EX 300`). Redis removes expired keys in two ways:

- **Lazily:** when you touch an expired key, Redis notices and deletes it.
- **Actively:** a background cycle samples keys with TTLs and deletes expired ones.

So memory from expired keys is reclaimed gradually, not to the millisecond.

### 2.4 Persistence: what happens on restart

Because data lives in RAM, a restart loses it unless you turn on persistence:

- **RDB snapshots:** save a full copy to disk every so often. Small and fast to restore, but you lose whatever changed since the last snapshot.
- **AOF (append-only file):** log every write. Loses less data, uses more disk.

One of our environments runs with persistence **off**. That's fine for a cache. It's not fine for data that exists only in Redis. Ask yourself: **"If Redis restarted right now, what would we lose?"** If the answer is "something we can't rebuild", you need persistence, backups, or a second home for that data.

---

## Part 3: Pick the data structure by the question you'll ask

A Redis value isn't just a string. It's one of several structures, each with commands that are fast for particular questions.

| Structure | Looks like | Great for | Key commands |
|---|---|---|---|
| String | `"hello"` or a number | Caching, counters | `SET`, `GET`, `INCR` |
| Hash | A small dictionary | One object's fields | `HSET`, `HGET`, `HGETALL` |
| List | Ordered sequence | Queues, recent items | `LPUSH`, `RPOP`, `LRANGE` |
| Set | Unique members | Tags, "has this user seen X" | `SADD`, `SISMEMBER` |
| **Sorted set (ZSET)** | Unique members, each with a **score** | Rankings, timelines, **indexes** | `ZADD`, `ZRANGE`, `ZCARD`, `ZREM` |
| Stream | Append-only log | Event pipelines | `XADD`, `XREADGROUP` |

The useful question isn't "what does my data look like?" It's **"what will I ask about it?"** If you'll ask "give me the newest 50, and how many are there?", that's a sorted set with time as the score.

### A quick word on cost ("Big O")

How long a command takes depends on how much data it touches:

| Command | Cost | In plain words |
|---|---|---|
| `GET`, `HGET`, `ZCARD` | O(1) | Same speed no matter how big things get |
| `ZADD`, `ZREM` | O(log N) | Grows very slowly with size |
| `ZRANGE` for a page of M items | O(log N + M) | Proportional to the page, not the whole set |
| `KEYS *`, a full `SCAN` | O(N) | Proportional to **every key in the database** |

Our old Calls endpoint was the last row: an O(N) walk over every session ever stored, just to show 50 rows. It got slower every day, and it couldn't count.

---

## Part 4: Indexing when Redis has no WHERE clause

In SQL you write `SELECT ... WHERE status = 'ended' ORDER BY started_at DESC LIMIT 50`, and the database uses an index to answer quickly.

Plain Redis has **no secondary indexes** and no `WHERE`. You can fetch a key by its exact name, or you can scan everything. If you want "the newest 50 finished calls", **you build and maintain the index yourself**, usually with sorted sets.

(Redis does have an add-on query engine, RediSearch, that indexes hashes and JSON for you. More on when to choose it at the end of this part.)

### 4.1 Our call index

We added a few small keys next to the existing session data:

| Key | Type | Member → score | Purpose |
|---|---|---|---|
| `calls:live` | ZSET | call id → last heartbeat time | Calls happening now |
| `calls:history` | ZSET | call id → call start time | Finished calls, newest first |
| `calls:history:dir:inbound` (also `outbound`, `browser`) | ZSET | call id → start time | History filtered by direction |
| `call_summary:{sid}` | HASH | field → value | Exactly what one row on the page shows |
| `calls:index:reconcile_lock` | STRING | | "One backfill at a time" lock |

[![Diagram: 4.1 Our call index](/diagrams/02-redis-memory-indexing-scaling/03-4-1-our-call-index.svg)](/diagrams/02-redis-memory-indexing-scaling/03-4-1-our-call-index.svg)

The idea: **the index stores only ids and a sort key; the summary stores only what the list page needs; the full session is read only when you open a call.** Each layer is small.

### 4.2 The read path: before and after

Before:

[![Diagram: 4.2 The read path: before and after (1 of 2)](/diagrams/02-redis-memory-indexing-scaling/04-4-2-the-read-path-before-and-after.svg)](/diagrams/02-redis-memory-indexing-scaling/04-4-2-the-read-path-before-and-after.svg)

After:

[![Diagram: 4.2 The read path: before and after (2 of 2)](/diagrams/02-redis-memory-indexing-scaling/05-4-2-the-read-path-before-and-after.svg)](/diagrams/02-redis-memory-indexing-scaling/05-4-2-the-read-path-before-and-after.svg)

`ZCARD` gives the true total instantly. `ZREVRANGE` gives one page in order. A **pipeline** sends all 50 `HGETALL` commands in one network round trip instead of 50.

After deploying, our dev environment showed History **152**, with pages of 50 + 50 + 50 + 2, and a median response time of **11 ms**.

### 4.3 The write path: keeping the index true

An index is only useful if it's always right. That's the hard part. Every change to a call has to update the index, and our backend runs **several replicas**. The start of a call and its end are often handled by different replicas.

[![Diagram: 4.3 The write path: keeping the index true](/diagrams/02-redis-memory-indexing-scaling/06-4-3-the-write-path-keeping-the-index-true.svg)](/diagrams/02-redis-memory-indexing-scaling/06-4-3-the-write-path-keeping-the-index-true.svg)

Here it is in simplified Python with `redis-py` (the real code handles more edge cases):

```python
import redis.asyncio as redis

r = redis.Redis(host="localhost", port=6379, decode_responses=True)

async def mark_started(sid: str, started_at: float, summary: dict) -> None:
    await r.hset(f"call_summary:{sid}", mapping=summary)
    await r.zadd("calls:live", {sid: started_at})

async def heartbeat(sid: str, now: float) -> None:
    # XX: only update calls that are already live (never create one here).
    # GT: only move the score forward (a late, stale write can't rewind it).
    await r.zadd("calls:live", {sid: now}, xx=True, gt=True)

async def mark_ended(sid: str, started_at: float, direction: str) -> None:
    await r.zrem("calls:live", sid)
    await r.zadd("calls:history", {sid: started_at})
    await r.zadd(f"calls:history:dir:{direction}", {sid: started_at})

async def list_history(offset: int = 0, page_size: int = 50) -> dict:
    total = await r.zcard("calls:history")
    ids = await r.zrevrange("calls:history", offset, offset + page_size - 1)
    async with r.pipeline(transaction=False) as pipe:
        for sid in ids:
            pipe.hgetall(f"call_summary:{sid}")
        rows = await pipe.execute()
    return {"total": total, "items": rows}
```

Three design ideas are worth stealing:

**1. Make every write idempotent.** An idempotent operation gives the same result whether it runs once or five times. A call's "ended" event can arrive twice (once from the voice engine, once from the phone system's webhook). `ZREM` on something already removed does nothing, and `ZADD` of the same member just updates its score. Running `mark_ended` twice is harmless.

**2. Use ZADD's flags to say exactly what you mean.**

| Flag | Meaning | Why we used it |
|---|---|---|
| `NX` | Only add new members | |
| `XX` | Only update existing members | A heartbeat must never create a live call |
| `GT` | Only update if the new score is greater | Time only moves forward, even if writes arrive out of order |

**3. Plan for things that never finish.** If a replica crashes mid-call, nobody sends "ended". A **reaper** moves calls with no heartbeat for 30 minutes into history. Every index needs an answer to "what if the cleanup event never comes?".

### 4.4 Backfill, and a lock across replicas

The index was new, but old calls already existed. A **reconcile** job walks the old sessions once and builds the index from them. We only want one replica doing that at a time, so we use the classic Redis lock:

```text
SET calls:index:reconcile_lock <replica-id> NX EX 3600
```

- `NX`: only set it if nobody holds it.
- `EX 3600`: it expires after an hour on its own, so a crashed replica can't hold it forever.

Whoever gets `OK` does the work. Everyone else gets `nil` and moves on.

### 4.5 Filters, and admitting when a count is too expensive

The page also filters by agent, workflow and outcome. Those aren't in the sorted set's score, so the server has to read summaries and check them. To keep that bounded, a filtered request reads at most 5,000 summaries. If it hits the cap, the API says so (`total_capped`) and the UI shows "5000+" rather than pretending. An honest "5000+" beats a fast wrong number.

### 4.6 Build your own index, or use RediSearch?

| | Hand-built sorted sets | RediSearch (Redis Query Engine) |
|---|---|---|
| Setup | Code only | Module must be available on your Redis |
| Queries | Only the orders and filters you designed | Rich filters, full text, sorting |
| Consistency | Your code must update the index on every write | Indexes hashes/JSON automatically |
| Works anywhere | Yes, any Redis | Depends on tier and setup |

On Azure Managed Redis, modules are chosen when the cache is created, and RediSearch has cluster-policy requirements. Check the current docs before you count on it. We already had a running cache without it, and our questions were simple ("newest first, by direction"), so hand-built sorted sets were the right call.

---

## Part 5: How Redis scales

Sooner or later you'll ask for more: more memory, more throughput, or more safety. There are three different answers.

### 5.1 Scale up (vertical)

Move to a bigger machine: more RAM, more CPU. It's the simplest option, because nothing about your code changes. The limit is the biggest machine available, and one Redis process only uses one core for commands.

### 5.2 Scale out (horizontal): sharding with hash slots

Split the data across several Redis processes, called **shards**. Redis Cluster does this with **16,384 hash slots**:

1. Take the key name and compute `CRC16(key) mod 16384`. That's the key's **slot**.
2. Each shard owns a range of slots.
3. The client sends each command to the shard that owns that key's slot.

[![Diagram: 5.2 Scale out (horizontal): sharding with hash slots (1 of 2)](/diagrams/02-redis-memory-indexing-scaling/07-5-2-scale-out-horizontal-sharding-with-hash-slot.svg)](/diagrams/02-redis-memory-indexing-scaling/07-5-2-scale-out-horizontal-sharding-with-hash-slot.svg)

If the client asks the wrong shard, the shard doesn't fetch the data for you. It replies **MOVED**, with the right address, and a cluster-aware client updates its map and retries:

[![Diagram: 5.2 Scale out (horizontal): sharding with hash slots (2 of 2)](/diagrams/02-redis-memory-indexing-scaling/08-5-2-scale-out-horizontal-sharding-with-hash-slot.svg)](/diagrams/02-redis-memory-indexing-scaling/08-5-2-scale-out-horizontal-sharding-with-hash-slot.svg)

Sharding changes how you design keys:

- **A command that touches several keys only works if they're all in the same slot.** Otherwise you get a `CROSSSLOT` error. That includes `MULTI`/`EXEC` transactions and many multi-key commands.
- You can force keys into one slot with a **hash tag**: only the part in `{braces}` is hashed, so `{call:abc}:summary` and `{call:abc}:events` share a slot. Use this with care: tag too much together and one shard does all the work (a "hot shard").

Our rule for the call index was simple: **every command names exactly one key.** When we need many keys (the 50 summaries for a page), we use a **non-transactional pipeline**. The client splits it by shard behind the scenes. That design works the same on a single node and on a cluster.

### 5.3 Replicas: scaling for safety

A **replica** is a copy of a shard that follows the primary. If the primary dies, a replica is promoted. Replication is asynchronous, so a failover can lose the last few writes. Replicas protect **availability**; persistence and backups protect **data**. You usually want both.

[![Diagram: 5.3 Replicas: scaling for safety](/diagrams/02-redis-memory-indexing-scaling/09-5-3-replicas-scaling-for-safety.svg)](/diagrams/02-redis-memory-indexing-scaling/09-5-3-replicas-scaling-for-safety.svg)

### 5.4 Azure Managed Redis in practice

We run **Azure Managed Redis**, Microsoft's current managed Redis. A few things we learned:

- **Tiers trade memory against CPU:** Memory Optimized (most memory per vCPU), Balanced, Compute Optimized (most CPU per GB), and Flash Optimized (part of the data on fast NVMe disk). Pick by your bottleneck: memory-bound data, or CPU-bound traffic.
- **Cluster policy matters to your client:**
  - **Enterprise** policy puts a proxy in front, so your client sees one endpoint, like a single Redis.
  - **OSS** policy exposes the shards directly. It's faster, but your client **must be cluster-aware** and handle `MOVED`.
- **Scaling** means moving to a bigger size or a different tier. Read the current docs on which moves are allowed (scaling down has historically been more limited than scaling up) and test them in a non-production cache first.
- **High availability** (a replica for each shard) is on by default. Keep it on for anything that matters.
- **It listens on port 10000, over TLS.**

One gotcha cost us an afternoon. In OSS cluster mode, the cache told our client about its shards **by IP address**, but its TLS certificate only names the **host name**. Strict certificate checking failed. The tempting fix is to turn verification off. The better fix is to tell the client "connect to this IP, but check the certificate against the real host name":

```python
from redis.cluster import RedisCluster

HOST = "myredis.canadacentral.redis.azure.net"

rc = RedisCluster(
    host=HOST,
    port=10000,
    ssl=True,
    username=OBJECT_ID,          # Entra ID auth: your identity's object id
    password=ACCESS_TOKEN,       # a token for https://redis.azure.com/.default
    address_remap=lambda addr: (HOST, addr[1]),  # keep TLS checks on the real host name
)
```

### 5.5 Don't forget the app side of scaling

When you add backend replicas, you multiply connections: **replicas × shards × connection pool size**. Watch the connected-clients metric. Also check that your logic is safe with many replicas, which is exactly why our index writes are idempotent and the backfill takes a lock.

What to monitor:

| Metric | Why |
|---|---|
| Used memory % | Approaching `maxmemory` means evictions or errors |
| Evicted keys | Anything above zero with `volatile-lru` means TTL keys are disappearing early |
| Server load / CPU | Above roughly 70-80% sustained, latency climbs |
| Connected clients | Connection leaks, pool sizing |
| Cache hits / misses | Is your cache actually helping? |
| Latency (p95, p99) | One slow command hurts everyone |

---

## Part 6: Security basics

Redis often holds personal data. Ours holds caller phone numbers and transcripts while calls are live. Treat it like a database, not a scratchpad:

- **Use Entra ID (Azure AD) authentication and turn off access keys.** Shared keys leak into config files and chat messages. Identities can be audited and revoked.
- **Grant access per identity, with the least access needed.** On Azure Managed Redis these are *access policy assignments*. When you need temporary access to debug, add it, use it, and remove it.
- **Use private networking** (private endpoint) and **TLS**. See the networking post in this series for how DNS can quietly undo a private endpoint.
- **Don't log values.** Log key names and counts, not phone numbers.

---

## Part 7: Try it yourself

All you need is Docker.

<details>
<summary>Show the hands-on steps: about 15 minutes</summary>

```bash
docker run -d --name redis-lab -p 6379:6379 redis:7
docker exec -it redis-lab redis-cli
```

Build a tiny call index:

```text
ZADD calls:history 1764000000 call-1 1764000300 call-2 1764000600 call-3
ZCARD calls:history
ZREVRANGE calls:history 0 1 WITHSCORES
HSET call_summary:call-3 agent account_mgmt outcome completed duration_s 94
HGETALL call_summary:call-3
```

See the ZADD flags at work:

```text
ZADD calls:live 1764000900 call-4
ZADD calls:live XX GT 1764000960 call-4
ZADD calls:live XX GT 1764000000 call-4
ZSCORE calls:live call-4
ZADD calls:live XX GT 1764000999 call-99
ZCARD calls:live
```

The third `ZADD` is ignored because its score is older (`GT`). The last one is ignored because `call-99` was never live (`XX`), so `ZCARD` still says 1.

Peek at memory:

```text
CONFIG GET maxmemory-policy
MEMORY USAGE call_summary:call-3
OBJECT ENCODING calls:history
INFO memory
```

Try the lock:

```text
SET lock:demo replica-a NX EX 30
SET lock:demo replica-b NX EX 30
TTL lock:demo
```

The first returns `OK`, the second `(nil)`. Wait 30 seconds and the lock is free again.

Clean up with `docker rm -f redis-lab`.

</details>

---

## Best-practices checklist

- [ ] Never use `KEYS *` in production. If you're scanning everything on a hot path, you need an index.
- [ ] Choose the data structure by the **question** you'll ask.
- [ ] Return **true totals** (`ZCARD`), not page lengths.
- [ ] Make index writes **idempotent**, and plan for events that never arrive (a reaper).
- [ ] Know your eviction policy, and decide on purpose which keys have TTLs.
- [ ] Ask "what do we lose if Redis restarts?" and set persistence or backups to match.
- [ ] Design keys for clustering early: single-key commands, pipelines, hash tags only when needed.
- [ ] Keep TLS verification **on**, even when it's inconvenient.
- [ ] Use Entra ID auth, least privilege, and no values in logs.
- [ ] Alert on memory %, evictions, CPU and latency.

---

## Glossary

<details>
<summary>Show all 14 terms</summary>

- **In-memory:** data is kept in RAM, not on disk.
- **Key / value:** every item in Redis has a name (key) and a value (one of the data structures).
- **TTL:** time to live, seconds until a key expires.
- **maxmemory / eviction policy:** the memory ceiling, and the rule for what to delete when you reach it.
- **LRU / LFU:** least recently used / least frequently used.
- **RDB / AOF:** snapshot and append-only-log persistence.
- **Sorted set (ZSET):** unique members, each with a numeric score, kept in score order.
- **Pipeline:** sending many commands in one round trip.
- **Idempotent:** safe to run more than once with the same result.
- **Shard:** one Redis process holding part of the data.
- **Hash slot:** one of 16,384 buckets that keys are assigned to in a cluster.
- **MOVED:** a cluster's reply meaning "that key lives on another shard".
- **Hash tag:** the `{part}` of a key name used to choose its slot.
- **Replica:** a copy of a shard, used for failover.

</details>

---

## Key takeaways

1. Redis is fast because it's in memory and runs simple commands one at a time. That's also why one O(N) command can hurt everyone.
2. Memory is the budget. Know your `maxmemory`, your eviction policy and which keys have TTLs.
3. Redis has no `WHERE`. If you need to list, sort or count, **build an index** (usually sorted sets) and keep it true on every write.
4. Scale up for simplicity, scale out with shards for size and throughput, and add replicas for availability. Design keys so that clustering doesn't surprise you.
