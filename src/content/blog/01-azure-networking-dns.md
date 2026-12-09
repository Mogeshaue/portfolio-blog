---
title: "One Request in Five: What a Flaky Database Taught Us About Azure Networking"
summary: "A beginner's guide to VNets, hub and spoke, peering, private endpoints and DNS, told through a real bug."
date: "2026-08-18"
tags: ["azure", "networking", "dns", "private-endpoints", "cosmos-db", "troubleshooting"]
draft: false
---

> **Who this is for:** developers and new cloud engineers who have deployed a few things to Azure but never had to think hard about networks.\
> **Reading time:** about 25 minutes. The hands-on lab at the end takes about 45 minutes more.\
> **What you'll learn:** what a VNet and a subnet really are, why companies use a hub-and-spoke design, how peering works (and what it won't do), the three ways to reach an Azure service like a database, and how DNS quietly decides which of those ways your traffic takes.

---

## The bug that started it

For a few weeks, our staging environment had a strange habit. You opened our voice agent console and the agents list was empty. Or the "Create agent" page loaded with nothing in the model dropdown. You pressed refresh, and everything was there.

Our first suspect was the browser cache. A refresh fixed the page, and that is usually what stale cached data looks like. Our second suspect was Redis, which sits between our app and some of its data. Neither one fit. A cache keeps giving the same stale answer until it expires, but here an empty page and a full page could come back seconds apart for the same request.

The logs told a clearer story than the screen. Some of the calls from our backend to the database (Azure Cosmos DB) were failing with this:

```text
pymongo.errors.OperationFailure: Request blocked by network firewall (code 18)
```

In one week, the "saved agents" endpoint failed on 14 of 71 requests, and "saved workflows" on 23 of 66. That's roughly one request in five. Good and bad requests were mixed together in the same minutes. Nobody had touched the firewall.

The cause turned out to be DNS. To see why, you need about six networking ideas. We'll build them up one at a time, then come back to the bug.

---

## Part 1: Your own network in the cloud

### 1.1 The virtual network (VNet)

A **VNet** is your own private network inside Azure.

A useful picture: Azure is a huge office building, and a VNet is a floor you rent. Azure owns the building, but on your floor you choose the room numbers and decide who can walk where. Other tenants can't wander onto your floor.

When you create a VNet, you give it an **address space**: a range of private IP addresses written in CIDR notation, like `10.1.0.0/16`.

#### CIDR in two minutes

An IPv4 address has 32 bits. The number after the slash says how many of those bits are fixed. The rest are free to hand out to machines. **A smaller number after the slash means a bigger network.**

| CIDR | Addresses | Typical use |
|---|---|---|
| `/16` | 65,536 | A whole VNet |
| `/24` | 256 | A normal subnet |
| `/27` | 32 | A small subnet |
| `/28` | 16 | A tiny subnet, e.g. a DNS resolver endpoint |

Private networks use three reserved ranges: `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16`. Pick ranges that **won't collide** with your office network or with your other VNets. You'll see why in the peering section.

### 1.2 Subnets

If the VNet is your floor, **subnets** are the rooms. Each subnet takes a slice of the VNet's address space. You place resources into subnets, and you attach rules to subnets.

One detail surprises everyone: **Azure keeps 5 addresses in every subnet** (the first four and the last one). A `/24` has 256 addresses, but only 251 are usable.

Things you can attach to a subnet:

- **Network Security Group (NSG):** allow/deny rules by source, destination and port. Think of them as door locks.
- **Route table (UDR, user-defined route):** overrides where traffic goes, for example "send everything through the firewall first".
- **Delegation:** some services want a subnet all to themselves (Container Apps environments, App Service VNet integration, DNS Private Resolver endpoints).
- **Service endpoints:** a way to reach Azure services, covered in Part 2.

[![Diagram: 1.2 Subnets](/diagrams/01-azure-networking-dns/01-1-2-subnets.svg)](/diagrams/01-azure-networking-dns/01-1-2-subnets.svg)

By default, **every subnet in a VNet can reach every other subnet**. Azure adds "system routes" for that automatically. NSGs are how you narrow it down.

**About getting out to the internet:** historically, VMs in Azure could reach the internet with no setup ("default outbound access"). Microsoft is retiring that for new networks, so plan an explicit way out, such as a **NAT Gateway** or a firewall. As a bonus, you get a **stable outbound IP**, which matters the day a partner asks "which IP should we allow-list?". (Our backend runs in a shared environment with about 180 possible outbound IPs. Try allow-listing that.)

### 1.3 Hub and spoke

One VNet is fine for a hobby project. A company ends up with dozens: one per app, per environment, per team. Many of them need the same shared things:

- a connection to the office or data center (VPN or ExpressRoute),
- a central firewall,
- DNS servers, often the company's Active Directory domain controllers,
- shared tools like Azure Bastion.

Copying those into every VNet would be expensive and messy. So most companies use **hub and spoke**:

- The **hub** VNet holds the shared things.
- Each **spoke** VNet holds one workload (for example "voice agent, staging").
- Spokes connect to the hub with **peering**.

[![Diagram: 1.3 Hub and spoke](/diagrams/01-azure-networking-dns/02-1-3-hub-and-spoke.svg)](/diagrams/01-azure-networking-dns/02-1-3-hub-and-spoke.svg)

Usually a central platform or infrastructure team owns the hub, and app teams own their spokes. Remember that split: it explains why, in our story, we could see the problem but couldn't fix it at the source.

### 1.4 VNet peering

**Peering** connects two VNets so that machines in one can reach machines in the other by private IP. Traffic stays on Microsoft's backbone network and never touches the public internet.

Four rules cover most peering surprises:

1. **Address spaces must not overlap.** If both VNets use `10.1.0.0/16`, Azure can't know which one you mean. This is why you plan IP ranges early.
2. **A peering has two halves.** You create one link from A to B and another from B to A. The state only becomes `Connected` once both exist.
3. **Peering is not transitive.** If spoke A is peered with the hub, and the hub with spoke B, **A still can't reach B.** To let spokes talk, send their traffic through a firewall in the hub (with route tables), peer them directly, or use a managed option like Azure Virtual WAN.
4. **Peering doesn't change DNS.** Peering moves packets. It doesn't tell anyone what names mean. Keep this one in mind for Part 3.

[![Diagram: 1.4 VNet peering](/diagrams/01-azure-networking-dns/03-1-4-vnet-peering.svg)](/diagrams/01-azure-networking-dns/03-1-4-vnet-peering.svg)

Each half of a peering has a few switches:

| Setting | Set it on | What it means |
|---|---|---|
| Allow virtual network access | both sides | The two VNets can talk at all. Almost always on. |
| Allow forwarded traffic | both sides | Accept traffic that a firewall/router forwarded, not just traffic that started in the other VNet. Needed when the hub firewall routes between spokes. |
| Allow gateway transit | hub side | "Spokes may use my VPN/ExpressRoute gateway." |
| Use remote gateways | spoke side | "Send my on-premises traffic through the hub's gateway." |

Creating both halves with the Azure CLI:

```bash
az network vnet peering create -g rg-network -n hub-to-spoke \
  --vnet-name vnet-hub --remote-vnet vnet-spoke \
  --allow-vnet-access --allow-forwarded-traffic

az network vnet peering create -g rg-network -n spoke-to-hub \
  --vnet-name vnet-spoke --remote-vnet vnet-hub \
  --allow-vnet-access --allow-forwarded-traffic
```

(If the VNets are in different resource groups or subscriptions, pass the full resource ID to `--remote-vnet`.)

---

## Part 2: Three doors into an Azure service

Your app lives in a VNet. Your database (Cosmos DB, Storage, Key Vault and so on) does **not**. These are PaaS services that Microsoft runs, and by default each one has a **public endpoint**: a public IP address and a name like `myaccount.mongo.cosmos.azure.com`.

There are three ways to reach it. Think of them as three doors.

### Door 1: the public endpoint and the IP firewall

The service is on the internet, and its firewall allows a list of **public IP addresses**. It's simple, but you must know your app's outbound IP, and that IP must not change. With 180 possible outbound IPs, this door wasn't really an option for us.

### Door 2: service endpoints

You switch on a **service endpoint** for a service type (say `Microsoft.AzureCosmosDB`) on your subnet. Traffic still goes to the service's **public IP**, but Azure carries it over its backbone and **tags it with your subnet's identity**. The service's firewall can then say "allow traffic from subnet `snet-app` of VNet `vnet-spoke`" (a **VNet rule**), with no IP addresses involved.

### Door 3: private endpoints

A **private endpoint** puts a network card **inside your subnet**, with a private IP like `10.1.2.17`, that leads to **one specific resource** (your Cosmos account, not all of Cosmos). Your traffic never touches the public side at all. You can then switch off public access on the service completely.

[![Diagram: Door 3: private endpoints](/diagrams/01-azure-networking-dns/04-door-3-private-endpoints.svg)](/diagrams/01-azure-networking-dns/04-door-3-private-endpoints.svg)

| | Public + IP rules | Service endpoint | Private endpoint |
|---|---|---|---|
| IP your app connects to | Public | Public | **Private** |
| Firewall identifies you by | Your public IP | Your subnet | It's your own NIC |
| Reachable from on-premises | Via internet | No | Yes, over VPN/ExpressRoute |
| Needs DNS changes | No | No | **Yes** |
| Cost | Free | Free | Per hour + per GB |
| Can public access be fully off | No | No | Yes |

Look at the second-to-last useful row: **a private endpoint needs DNS changes.** That's the whole story of our bug.

> **The private endpoint is a door. DNS is the signpost.** If the signpost still points to the front door, people walk to the front door, find it locked, and leave. Your shiny private endpoint sits unused.

---

## Part 3: DNS, the part that bit us

### 3.1 DNS in one minute

Computers connect to IP addresses. People and config files use names. **DNS** turns names into addresses.

- Your app asks a **resolver** (a DNS server it's configured to use) "what is `myaccount.mongo.cosmos.azure.com`?".
- If the resolver doesn't know, it asks the **authoritative** servers for that name, starting from the top of the internet's DNS tree.
- An answer can be an **A record** (the IP address) or a **CNAME** (an alias: "that name is really this other name, go look that up").
- Every answer comes with a **TTL** (time to live) in seconds. Resolvers **cache** the answer for that long. Caching makes DNS fast. As you'll see, it also makes DNS bugs strange and intermittent.

### 3.2 How a private endpoint changes DNS

Here's the trick Azure uses. The public name of your Cosmos account is always a **CNAME** to a `privatelink` name:

```text
myaccount.mongo.cosmos.azure.com
   └─ CNAME → myaccount.privatelink.mongo.cosmos.azure.com
         ├─ (resolver CAN see the private DNS zone)  → A 10.1.2.17          private endpoint
         └─ (resolver CANNOT see it, public answer)  → CNAME cdb-ms-prod-xxx.cloudapp.azure.com
                                                       → A 203.0.113.10     public endpoint
```

Your app always uses the same normal name. **Which IP it gets depends entirely on which DNS server answers.**

[![Diagram: 3.2 How a private endpoint changes DNS](/diagrams/01-azure-networking-dns/05-3-2-how-a-private-endpoint-changes-dns.svg)](/diagrams/01-azure-networking-dns/05-3-2-how-a-private-endpoint-changes-dns.svg)

### 3.3 Azure DNS, private DNS zones and VNet links

Out of the box, every VNet uses **Azure-provided DNS**, a resolver at the magic address `168.63.129.16`. It's only reachable from inside Azure.

To make the `privatelink` name return a private IP, you create an **Azure Private DNS zone** named exactly `privatelink.mongo.cosmos.azure.com` and put an A record for your account in it. When you create the private endpoint with a **DNS zone group**, Azure writes and maintains that record for you.

Then comes the rule that matters most:

> **A private DNS zone only answers for VNets that are *linked* to it, and only when those VNets actually ask Azure DNS.**

[![Diagram: 3.3 Azure DNS, private DNS zones and VNet links](/diagrams/01-azure-networking-dns/06-3-3-azure-dns-private-dns-zones-and-vnet-links.svg)](/diagrams/01-azure-networking-dns/06-3-3-azure-dns-private-dns-zones-and-vnet-links.svg)

Two more facts that save hours:

- **One VNet can be linked to only one zone with a given name.** So companies keep **one central zone per `privatelink` name**, usually in the hub's subscription, rather than one per team.
- **The zone is just a database of records.** Creating it does nothing for VNets that aren't linked, or for VNets that don't use Azure DNS.

### 3.4 Custom DNS servers (where it gets tricky)

Many companies set their VNets' DNS servers to their own **Active Directory domain controllers** (DCs), so machines can resolve internal names like `fileserver.corp.example.com`. You can see this on a VNet under **DNS servers → Custom**.

Once you do that, **machines in that VNet stop asking Azure DNS.** They ask the DCs. The DCs know the company's internal names, but they know nothing about Azure Private DNS zones. To bridge the gap, the DCs need **conditional forwarders**: "for names under X, ask Azure DNS instead of the internet".

But the DCs might be on-premises, where `168.63.129.16` doesn't exist. That's what the next service is for.

### 3.5 Azure DNS Private Resolver

**Azure DNS Private Resolver** is a managed DNS service that lives in a VNet (usually the hub) and gives you two kinds of endpoints:

- **Inbound endpoint:** a private IP (e.g. `10.0.10.4`) that other DNS servers, including on-premises ones, can forward questions to. It answers them **as Azure DNS would from the hub VNet**, so it sees every private zone linked to the hub.
- **Outbound endpoint + forwarding ruleset:** lets Azure send questions out. For example, "names under `corp.example.com` go to the on-premises DCs".

[![Diagram: 3.5 Azure DNS Private Resolver](/diagrams/01-azure-networking-dns/07-3-5-azure-dns-private-resolver.svg)](/diagrams/01-azure-networking-dns/07-3-5-azure-dns-private-resolver.svg)

### 3.6 The golden rule: forward the public zone, not the privatelink zone

When you set up a conditional forwarder on a DC, it's tempting to forward the zone with "privatelink" in its name, because that's where the private record lives. **Don't.** Microsoft's guidance is to forward the **public** zone:

| Service | Private DNS zone (in Azure) | Conditional forwarder on your DNS servers |
|---|---|---|
| Cosmos DB (MongoDB API) | `privatelink.mongo.cosmos.azure.com` | `mongo.cosmos.azure.com` |
| Blob Storage | `privatelink.blob.core.windows.net` | `blob.core.windows.net` |
| Key Vault | `privatelink.vaultcore.azure.net` | `vault.azure.net`, `vaultcore.azure.net` |
| App Configuration | `privatelink.azconfig.io` | `azconfig.io` |

Why? Because the app asks for the **public** name. If your DNS server resolves that public name on the internet, the internet hands back the **whole chain**, all the way to the public IP. Forwarding the public zone sends the entire question to Azure, which walks the chain itself and gives the private answer at the end.

Keep this rule in mind. Our bug is what happens when it's broken.

---

## Part 4: Back to the bug

### 4.1 What our setup looked like

(Names and IPs here are simplified.)

- Our backend runs in **Azure Container Apps**, inside a subnet of a staging spoke VNet.
- That VNet's DNS servers were set to **three domain controllers**: one in the hub, two on-premises.
- Cosmos DB had a **private endpoint** at `10.1.2.17`, and its firewall allowed only a short list of public IPs. None of them were ours.
- An Azure Private DNS zone for `privatelink.mongo.cosmos.azure.com` existed, with the right record, but **it wasn't linked to any VNet.** (It wouldn't have helped anyway: the VNet asked the DCs, not Azure DNS.)
- So where did private answers come from at all? The DCs each held a **hand-made copy** of a zone called `privatelink.mongo.cosmos.azure.com`, with the private IPs typed in by hand.

That hand-made zone is the broken golden rule from section 3.6. The DCs were authoritative for the **privatelink** half of the name, but they resolved the **public** half (`mongo.cosmos.azure.com`) on the internet.

### 4.2 What happened, step by step

[![Diagram: 4.2 What happened, step by step](/diagrams/01-azure-networking-dns/08-4-2-what-happened-step-by-step.svg)](/diagrams/01-azure-networking-dns/08-4-2-what-happened-step-by-step.svg)

In plain words:

1. Most of the time, the DC had the first part of the chain (the alias) in its cache and answered the second part from its hand-made zone. **Private IP. Works.**
2. The public alias has a **TTL of 60 seconds**. When it expired, the DC asked the internet again, and the internet answered with **the whole public chain** in one reply, ending at the **public IP** with a TTL of 10 seconds. The DC passed that straight through.
3. The Container Apps platform runs a small DNS cache inside each replica. It kept that public answer for **10 seconds**.
4. Any new database connection opened in those 10 seconds went to the **public endpoint**, where the Cosmos firewall didn't know us. **Blocked.**

Ten bad seconds out of every sixty or so is about **one in five**. That matched our failure rate almost exactly.

```text
 time ─────────────────────────────────────────────────────────────────────────►
 0 s                                             ~60 s        ~70 s
 │ private  private  private  private  private   │ PUBLIC     │ private  private ...
 │                                               │ (10 s)     │
                                                 ▲
                                    DC's cached alias expires,
                                    one public reply leaks through
```

### 4.3 Why did a refresh "fix" it?

A database driver keeps a **pool of open connections**. An open connection doesn't look up DNS again. It's already connected.

- While someone used the site continuously, requests reused open (private) connections, and everything worked.
- After a pause of a couple of minutes, idle connections were closed. The next page load had to open **new** connections, which meant **fresh DNS lookups**, which sometimes landed in a public window.
- Pressing refresh a few seconds later usually landed outside the window. "Fixed."

And the frontend made it look like empty data instead of an error, because it treated a failed request as "no results". (That's a separate lesson: don't let your UI swallow errors.)

### 4.4 How we proved it (the useful part)

Each step below is a technique you can reuse.

**1. Find the real error.** The API returned a generic 503. The real message, `Request blocked by network firewall`, was only in the exception logs. Always find the underlying error before forming a theory.

**2. Test DNS from inside the app, not your laptop.** Your laptop uses different DNS servers. We opened a shell in the running container (Azure portal → Container App → Monitoring → Console).

**3. Test the way real traffic behaves.** Our first test was 60 lookups one after another. All 60 were private, and we almost closed the case. Real page loads open many connections at once, over several minutes. So we ran **20 rounds of 20 parallel lookups**:

```bash
for round in $(seq 1 20); do
  for i in $(seq 1 20); do
    getent ahosts myaccount.mongo.cosmos.azure.com | awk 'NR==1 {print $1}' &
  done
  wait
  sleep 5
done | sort | uniq -c
```

Result: **320 private, 80 public.** Twenty percent, the same as the failure rate. A test run at the wrong moment proves nothing.

**4. Ask each DNS server directly.** Asking Azure DNS (`168.63.129.16`) gave the public IP every time, so the Azure private zone wasn't involved. Reading the VNet's settings showed the custom DNS servers:

```bash
az network vnet show -g rg-network -n vnet-stg --query dhcpOptions.dnsServers
```

Then we queried each DC directly with `nslookup myaccount.mongo.cosmos.azure.com <dc-ip>`. That's how we found each one was authoritative for its own hand-made `privatelink` zone.

**5. Look at the time pattern.** A loop that printed the answer and its TTL every second showed public windows of up to 10 seconds, about every 60 seconds. That matched the public chain's TTLs exactly: 60 s on the alias, 10 s on the public A record.

> **A lesson about evidence:** early on we wrote "the relay switches between two DNS servers". A teammate pushed back: our tests proved the answers were inconsistent, not why. They were right. The real mechanism (alias expiry on the DCs) only showed up once we asked each server directly. Write down what you've proven separately from what you suspect.

---

## Part 5: The fix, and how you should do it

### 5.1 The proper fix

On the domain controllers:

1. **Delete** the hand-made `privatelink.mongo.cosmos.azure.com` zone.
2. **Add a conditional forwarder** for `mongo.cosmos.azure.com` (the public zone!) pointing at a **DNS Private Resolver inbound endpoint** in the hub, or at `168.63.129.16` from a DC that runs inside Azure.
3. **Link** the Azure Private DNS zone `privatelink.mongo.cosmos.azure.com` to the **hub VNet**, where the resolver lives.

[![Diagram: 5.1 The proper fix](/diagrams/01-azure-networking-dns/09-5-1-the-proper-fix.svg)](/diagrams/01-azure-networking-dns/09-5-1-the-proper-fix.svg)

On a Windows DNS server, the forwarder is one line of PowerShell:

```powershell
Add-DnsServerConditionalForwarderZone -Name "mongo.cosmos.azure.com" `
  -MasterServers 10.0.10.4 -ReplicationScope "Forest"
```

A faster stop-gap is to create small zones on the DCs for just the exact Cosmos host names. It works, but it's one more hand-made copy to forget about.

### 5.2 What we actually did

The DCs are shared by the whole company and owned by another team, and changing them wasn't on the table. So we used **door 2 as a safety net**:

- Turned on the `Microsoft.AzureCosmosDB` **service endpoint** on our container subnet.
- Added a **VNet rule** to the Cosmos firewall for that subnet.

```bash
az network vnet subnet update -g rg-network --vnet-name vnet-stg -n snet-containers \
  --service-endpoints Microsoft.AzureCosmosDB

az cosmosdb network-rule add -g rg-app -n myaccount \
  --vnet-name vnet-stg --subnet snet-containers
```

[![Diagram: 5.2 What we actually did](/diagrams/01-azure-networking-dns/10-5-2-what-we-actually-did.svg)](/diagrams/01-azure-networking-dns/10-5-2-what-we-actually-did.svg)

Now, when DNS sends us to the public endpoint, the traffic arrives tagged with our subnet, and the firewall lets it in. After the change, about 100 storage requests in a row, including the first load after a 15-minute pause, had **zero blocks**.

Be honest about the trade-offs of a workaround like this:

- **The DNS bug is still there.** It also affects other services with private endpoints. App Configuration and Redis don't support service endpoints, so if anyone ever disables their public access, they'll break the same way.
- **It changes how the whole subnet reaches Cosmos.** Traffic from that subnet to *any* Cosmos account now arrives as "this subnet", not as a public IP. Another account that allow-listed our public IPs would suddenly stop recognizing us.
- **It depends on Cosmos public access staying on** ("selected networks").

Write those down next to the change. Future you will thank you.

---

## Part 6: Build it yourself (lab)

Reading about DNS is one thing. Breaking it on purpose is how it sticks. This lab builds a mini hub and spoke, a private endpoint for Blob Storage, and a DNS Private Resolver. Then you'll reproduce our bug.

**Cost:** the resolver and the VM cost a few dollars a day. Delete everything at the end.
**Where to run:** Azure Cloud Shell (Bash) is easiest.

<details>
<summary>Show the lab: 8 steps, about 45 minutes</summary>

### Step 1: Hub and spoke VNets

```bash
RG=rg-netlab
LOC=canadacentral
SA=netlab$RANDOM$RANDOM          # storage account names must be globally unique

az group create -n $RG -l $LOC

# Hub, with a small delegated subnet for the resolver's inbound endpoint
az network vnet create -g $RG -n vnet-hub -l $LOC \
  --address-prefixes 10.0.0.0/16 \
  --subnet-name snet-shared --subnet-prefixes 10.0.1.0/24
az network vnet subnet create -g $RG --vnet-name vnet-hub -n snet-dns-inbound \
  --address-prefixes 10.0.10.0/28 --delegations Microsoft.Network/dnsResolvers

# Spoke, with an app subnet and a private endpoint subnet
az network vnet create -g $RG -n vnet-spoke -l $LOC \
  --address-prefixes 10.1.0.0/16 \
  --subnet-name snet-app --subnet-prefixes 10.1.1.0/24
az network vnet subnet create -g $RG --vnet-name vnet-spoke -n snet-pe \
  --address-prefixes 10.1.2.0/24
```

### Step 2: Peer them (both halves)

```bash
az network vnet peering create -g $RG -n hub-to-spoke \
  --vnet-name vnet-hub --remote-vnet vnet-spoke \
  --allow-vnet-access --allow-forwarded-traffic
az network vnet peering create -g $RG -n spoke-to-hub \
  --vnet-name vnet-spoke --remote-vnet vnet-hub \
  --allow-vnet-access --allow-forwarded-traffic

az network vnet peering list -g $RG --vnet-name vnet-hub \
  --query "[].{name:name, state:peeringState}" -o table
```

You should see `Connected`. Try creating only one half first and look at the state. It will say `Initiated`.

### Step 3: A storage account with a private endpoint

```bash
az storage account create -g $RG -n $SA -l $LOC --sku Standard_LRS \
  --public-network-access Disabled
SA_ID=$(az storage account show -g $RG -n $SA --query id -o tsv)

az network private-endpoint create -g $RG -n pe-blob \
  --vnet-name vnet-spoke --subnet snet-pe \
  --private-connection-resource-id $SA_ID \
  --group-id blob --connection-name pe-blob-conn

# The private zone, linked to the HUB (where the resolver will live)
az network private-dns zone create -g $RG -n privatelink.blob.core.windows.net
az network private-dns link vnet create -g $RG -n link-hub \
  --zone-name privatelink.blob.core.windows.net \
  --virtual-network vnet-hub --registration-enabled false

# Let the private endpoint manage its own A record in the zone
az network private-endpoint dns-zone-group create -g $RG \
  --endpoint-name pe-blob -n default \
  --private-dns-zone privatelink.blob.core.windows.net --zone-name blob
```

### Step 4: DNS Private Resolver with an inbound endpoint

```bash
az extension add --name dns-resolver --upgrade
HUB_ID=$(az network vnet show -g $RG -n vnet-hub --query id -o tsv)
IN_SUBNET_ID=$(az network vnet subnet show -g $RG --vnet-name vnet-hub \
  -n snet-dns-inbound --query id -o tsv)

az dns-resolver create -g $RG -n dnsres-hub -l $LOC --id $HUB_ID

az dns-resolver inbound-endpoint create -g $RG --dns-resolver-name dnsres-hub \
  -n inbound -l $LOC \
  --ip-configurations "[{\"private-ip-address\":\"\",\"private-ip-allocation-method\":\"Dynamic\",\"id\":\"$IN_SUBNET_ID\"}]"

INBOUND_IP=$(az dns-resolver inbound-endpoint show -g $RG --dns-resolver-name dnsres-hub \
  -n inbound --query "ipConfigurations[0].privateIpAddress" -o tsv)
echo $INBOUND_IP
```

### Step 5: Point the spoke at the resolver

```bash
az network vnet update -g $RG -n vnet-spoke --dns-servers $INBOUND_IP
```

The spoke now uses "custom DNS", just like a company VNet pointed at its DCs. The difference is that this DNS server knows about the hub's private zones.

### Step 6: Test from inside the spoke

```bash
az vm create -g $RG -n vm-test --image Ubuntu2204 --size Standard_B1s \
  --vnet-name vnet-spoke --subnet snet-app --public-ip-address "" \
  --admin-username azureuser --generate-ssh-keys

az vm run-command invoke -g $RG -n vm-test --command-id RunShellScript \
  --scripts "nslookup $SA.blob.core.windows.net"
```

You should see the CNAME to `privatelink` and a `10.1.2.x` address:

```text
<account>.blob.core.windows.net  canonical name = <account>.privatelink.blob.core.windows.net.
Name:    <account>.privatelink.blob.core.windows.net
Address: 10.1.2.4
```

### Step 7: Break it on purpose

Remove the zone's link to the hub, wait a minute for caches to expire, and look again:

```bash
az network private-dns link vnet delete -g $RG -n link-hub \
  --zone-name privatelink.blob.core.windows.net --yes

az vm run-command invoke -g $RG -n vm-test --command-id RunShellScript \
  --scripts "sleep 60; nslookup $SA.blob.core.windows.net"
```

Now you get a **public** IP. Your private endpoint is still there and still healthy, but nobody is being sent to it. That's our bug in miniature. Put the link back with the command from step 3 and watch it recover.

### Step 8: Clean up

```bash
az group delete -n $RG --yes --no-wait
```

</details>

---

## Part 7: Cheat sheets

<details>
<summary>Planning checklist</summary>

- [ ] Write down every IP range in use (on-premises, every VNet) **before** creating a new VNet. No overlaps.
- [ ] Size subnets for growth, and remember the 5 reserved addresses.
- [ ] Decide early who owns the hub, DNS and the firewall, and how app teams request changes.
- [ ] One central Private DNS zone per `privatelink` name, linked to the hub (or to wherever your resolver lives).
- [ ] DNS servers forward the **public** zone (`mongo.cosmos.azure.com`, `blob.core.windows.net`, ...) to Azure, never a hand-made copy of `privatelink`.
- [ ] Use a NAT Gateway or firewall for a stable outbound IP if anyone will allow-list you.
- [ ] After adding a private endpoint, **test DNS from inside the workload**, under realistic load, more than once.

</details>

<details>
<summary>Troubleshooting commands</summary>

| Question | Command |
|---|---|
| Which DNS servers does this VNet use? | `az network vnet show -g RG -n VNET --query dhcpOptions.dnsServers` |
| What does this name resolve to, from here? | `nslookup NAME` or `getent ahosts NAME` (inside the workload) |
| What does a specific DNS server say? | `nslookup NAME SERVER_IP` |
| Is the private zone linked to my VNet? | `az network private-dns link vnet list -g RG -z ZONE -o table` |
| Does the private endpoint have a DNS zone group? | `az network private-endpoint dns-zone-group list -g RG --endpoint-name PE` |
| Is the peering connected? | `az network vnet peering list -g RG --vnet-name VNET -o table` |
| What's my service's firewall config? | `az cosmosdb show -g RG -n ACCOUNT --query "{public:publicNetworkAccess, ip:ipRules, vnet:virtualNetworkRules}"` |

</details>

<details>
<summary>Symptoms and likely causes</summary>

| You see | Suspect |
|---|---|
| "Blocked by firewall" from an app that has a private endpoint | DNS is returning the public IP |
| It fails sometimes, and refresh fixes it | Caching: DNS TTLs, connection pools |
| Works from one VNet, not another | Zone not linked, or that VNet uses custom DNS |
| Works from Azure, not from on-premises | On-prem DNS has no forwarder to an inbound endpoint |
| Spoke A can't reach spoke B | Peering isn't transitive |
| Peering state `Initiated` | Only one half was created |

</details>

---

## Glossary

<details>
<summary>Show all 15 terms</summary>

- **VNet:** your private network in Azure.
- **Subnet:** a slice of a VNet where resources live and rules apply.
- **CIDR:** notation for an IP range, e.g. `10.1.0.0/16`.
- **NSG:** network security group, allow/deny rules for subnets or NICs.
- **UDR:** user-defined route, overrides where traffic goes.
- **Hub and spoke:** shared services in one VNet (hub), workloads in others (spokes).
- **Peering:** private connection between two VNets. Not transitive.
- **Service endpoint:** reach a service's public IP over Azure's backbone, identified by your subnet.
- **Private endpoint:** a NIC in your subnet with a private IP for one specific resource.
- **Private DNS zone:** an Azure-hosted DNS zone that only linked VNets can see.
- **Azure DNS (168.63.129.16):** the default resolver inside every VNet.
- **DNS Private Resolver:** managed DNS with inbound and outbound endpoints for hybrid setups.
- **Conditional forwarder:** a DNS server rule: "for this domain, ask that server".
- **TTL:** how long a DNS answer may be cached, in seconds.
- **CNAME:** a DNS alias from one name to another.

</details>

---

## Key takeaways

1. A private endpoint only works if **DNS sends you to it**. Treat DNS as part of the network design, not an afterthought.
2. With custom DNS servers, Azure private zones are invisible until those servers **forward the public zone** to Azure DNS.
3. Intermittent failures plus "refresh fixes it" almost always means **caching**: DNS TTLs, connection pools, or both.
4. Test from **inside the workload**, under **realistic concurrency**, and write down what you've proven separately from what you suspect.
