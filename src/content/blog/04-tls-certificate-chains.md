---
title: "The Certificate That Was Only Half There: TLS, Certificate Chains, and Why curl Failed When the Browser Didn't"
summary: "How HTTPS proves who a server is, what a certificate chain is, where certificates live, and how one missing file broke our integration with another team's API."
date: "2026-11-17"
tags: ["tls", "security", "certificates", "networking", "azure", "troubleshooting"]
draft: false
---

> **Who this is for:** developers who have seen `CERTIFICATE_VERIFY_FAILED` and reached for `verify=False`. (We've all been tempted.)\
> **Reading time:** about 25 minutes.\
> **What you'll learn:** why TLS exists, how public-key cryptography and certificates work, what happens in a TLS handshake, how a certificate chain is built and checked, where certificates live on servers and clients, why browsers can hide a broken chain, and how to configure servers correctly (IIS, nginx, Azure Key Vault and Application Gateway).

---

## The story

Our voice agent helps employees unlock their accounts and reset passwords. The actual unlock is done by an internal API owned by another team, the Prism team. Our service calls their API with a managed identity token, and their API does the work.

The first real test call failed at the reset step. The log said:

```text
httpx.ConnectError: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed:
unable to get local issuer certificate
```

Plain `curl` from the same server agreed:

```text
curl: (60) SSL certificate problem: unable to get local issuer certificate
```

But opening the API's URL in a browser showed a perfectly happy padlock. So who was right?

Both were. The server was sending **only half of its certificate chain**. Browsers quietly fill in the missing half. Our code doesn't, and shouldn't. To see why, let's start with what TLS is for.

---

## Part 1: Why TLS exists

When our service calls the Prism API, the request crosses networks we don't control: switches, firewalls, proxies, maybe the internet. **TLS** (the "S" in HTTPS) protects that trip in three ways:

| Guarantee | Without it |
|---|---|
| **Confidentiality:** nobody in the middle can read the traffic | Anyone on the path could read passwords, one-time codes and tokens |
| **Integrity:** nobody can change the traffic undetected | Someone could change "unlock user A" into "unlock user B" |
| **Authentication:** you're really talking to the server you meant | Anyone could pretend to be the API and collect what you send |

The third one is the one people forget, and it's the one certificates are for. Encryption with an impostor is useless. You'd be having a very private conversation with the wrong person.

Keep this in mind for later: our request carries a **bearer token**. If we turned off certificate checks, we'd hand that token to whoever answered.

---

## Part 2: Public-key cryptography in five minutes

TLS is built on **key pairs**. A key pair is two mathematically linked keys:

- a **private key**, which the owner keeps secret, always;
- a **public key**, which can be shared with anyone.

They can be used in two directions:

[![Diagram: Part 2: Public-key cryptography in five minutes](/diagrams/04-tls-certificate-chains/01-part-2-public-key-cryptography-in-five-minutes.svg)](/diagrams/04-tls-certificate-chains/01-part-2-public-key-cryptography-in-five-minutes.svg)

**Signatures** are the important part for certificates. If a signature checks out with Alice's public key, the message was signed with Alice's private key, and nothing in it has changed since.

### Agreeing on a secret in public (key exchange)

TLS also needs both sides to agree on a shared secret key for fast encryption, without ever sending that key over the wire. That's what **Diffie-Hellman** key exchange does (modern TLS uses the elliptic-curve version, ECDHE). The classic picture uses paint:

[![Diagram: Agreeing on a secret in public (key exchange)](/diagrams/04-tls-certificate-chains/02-agreeing-on-a-secret-in-public-key-exchange.svg)](/diagrams/04-tls-certificate-chains/02-agreeing-on-a-secret-in-public-key-exchange.svg)

An eavesdropper sees only yellow, orange and green. Mixing paint is easy, and un-mixing it is practically impossible. The math works the same way. Both sides end up with the same secret, and nobody watching can work it out.

But there's a gap: how does the client know the "server" it's mixing paint with is the real server and not an impostor in the middle? **That's what the certificate proves.**

---

## Part 3: What a certificate is

A **certificate** is a small signed document that says: *"This public key belongs to this name, for these dates, and I, the issuer, vouch for it."*

Think of a passport. It has your name and photo (the name and public key), an expiry date, and it's issued and stamped by a government that border agents trust (the issuer's signature).

The main fields of an X.509 certificate (the standard format):

| Field | Example | Meaning |
|---|---|---|
| Subject | `CN=*.internal.example.com` | Who it's for |
| **Subject Alternative Names (SAN)** | `*.internal.example.com`, `internal.example.com` | The host names it's valid for. Modern clients check **this**, not the CN. |
| Issuer | `CN=DigiCert Global G2 TLS RSA SHA256 2020 CA1` | Who signed it |
| Validity | Not before / not after | The dates it's valid for |
| Public key | RSA 2048 or EC P-256 | The key the server proves it owns |
| Key usage / EKU | Server authentication | What it may be used for |
| **Authority Information Access (AIA)** | `http://cacerts.digicert.com/...crt` | Where to download the issuer's certificate. Remember this one. |
| Signature | ... | The issuer's signature over all of the above |

You can read any server's certificate yourself:

```bash
openssl s_client -connect example.com:443 -servername example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates -ext subjectAltName,authorityInfoAccess
```

---

## Part 4: The chain of trust

Who signs the certificates? **Certificate Authorities (CAs)**. But your computer doesn't trust thousands of CAs individually. It trusts a short list of **root CAs** that ship with your operating system or browser: the **trust store**.

Roots almost never sign server certificates directly. Their private keys are far too valuable: they're kept offline, in hardware security modules, in vaults. Instead, a root signs a few **intermediate CAs**, and the intermediates do the day-to-day signing. If an intermediate is ever compromised, it can be revoked without replacing a root that lives on billions of devices.

So a real server certificate sits at the bottom of a **chain**:

[![Diagram: Part 4: The chain of trust](/diagrams/04-tls-certificate-chains/03-part-4-the-chain-of-trust.svg)](/diagrams/04-tls-certificate-chains/03-part-4-the-chain-of-trust.svg)

To trust the leaf, the client must **build a path** from the leaf up to a root it already trusts, checking every signature along the way:

1. The leaf says "issued by CA1". Do I have CA1's certificate? **The server should have sent it.**
2. CA1 says "issued by Root G2". Do I have Root G2? **Yes, it's in my trust store.**
3. Check every signature, every date, and that the host name I connected to is in the leaf's SAN list.

**The rule that matters for this whole story:**

> **The server must send its leaf certificate *and* every intermediate. It should not send the root** (the client already has it, or the chain shouldn't be trusted anyway).

---

## Part 5: The TLS handshake, step by step

Here's how a TLS 1.3 connection starts. This is the "exchange" everyone talks about.

[![Diagram: Part 5: The TLS handshake, step by step](/diagrams/04-tls-certificate-chains/04-part-5-the-tls-handshake-step-by-step.svg)](/diagrams/04-tls-certificate-chains/04-part-5-the-tls-handshake-step-by-step.svg)

What each step does:

1. **ClientHello.** The client lists what it supports and sends its half of the key exchange. It also sends **SNI** (Server Name Indication): the host name it wants. One IP can host many sites, and SNI lets the server pick the right certificate.
2. **ServerHello.** The server picks the settings and sends its half of the key exchange. From now on, both sides have the shared secret and everything is encrypted.
3. **Certificate.** The server sends its chain. **This is where ours sent only the leaf.**
4. **CertificateVerify.** The server signs the handshake so far with its private key. This proves it *owns* the certificate, not just a copy of it (certificates are public, so anyone can have a copy).
5. **Finished** messages on both sides confirm nobody tampered with the handshake.
6. The client **validates the chain**. If anything fails, it must hang up.

(TLS 1.2, still common, takes one more round trip and sends the certificate before encryption starts, but the checks are the same.)

---

## Part 6: What went wrong for us, and why the browser lied

### 6.1 Peeling the onion, one layer at a time

Before blaming certificates, we checked each layer of the connection separately. It's a habit worth copying:

[![Diagram: 6.1 Peeling the onion, one layer at a time](/diagrams/04-tls-certificate-chains/05-6-1-peeling-the-onion-one-layer-at-a-time.svg)](/diagrams/04-tls-certificate-chains/05-6-1-peeling-the-onion-one-layer-at-a-time.svg)

Steps 4 and 5 were the clever part. Skipping verification **once, by hand, as a diagnostic** proved that everything else worked: the network path, the firewall allow-list, our app role, the API itself. Only the certificate check stood between us and a working integration. (And then we stopped using `-k`. More on that in Part 8.)

### 6.2 Looking at what the server actually sent

```bash
openssl s_client -connect api.internal.example.com:443 \
  -servername api.internal.example.com -showcerts </dev/null
```

The broken server's output (trimmed):

```text
depth=0 CN = *.internal.example.com
verify error:num=20:unable to get local issuer certificate
verify error:num=21:unable to verify the first certificate
---
Certificate chain
 0 s:CN = *.internal.example.com
   i:C = US, O = DigiCert Inc, CN = DigiCert Global G2 TLS RSA SHA256 2020 CA1
---
Verify return code: 21 (unable to verify the first certificate)
```

Only one certificate, number `0`, the leaf. Its issuer is CA1, and CA1 isn't there. A healthy server shows a second entry:

```text
Certificate chain
 0 s:CN = *.internal.example.com
   i:C = US, O = DigiCert Inc, CN = DigiCert Global G2 TLS RSA SHA256 2020 CA1
 1 s:C = US, O = DigiCert Inc, CN = DigiCert Global G2 TLS RSA SHA256 2020 CA1
   i:C = US, O = DigiCert Inc, OU = www.digicert.com, CN = DigiCert Global Root G2
---
Verify return code: 0 (ok)
```

A one-line check you can put in any runbook:

```bash
openssl s_client -connect HOST:443 -servername HOST -showcerts </dev/null 2>/dev/null \
  | grep -c "BEGIN CERTIFICATE"
```

`1` means leaf only, which is almost certainly broken for non-browser clients. `2` or more is what you want.

### 6.3 Why the browser showed a padlock

Two separate things fooled the browser test.

**1. Browsers repair broken chains.** Remember the **AIA** field in the leaf, with the URL of the issuer's certificate? Most browsers use it: when the intermediate is missing, they **download it** (or reuse one they've cached from another site) and carry on. Python, curl and most server-side libraries built on OpenSSL deliberately don't. So "works in the browser" says very little about whether the chain is correct.

[![Diagram: 6.3 Why the browser showed a padlock (1 of 2)](/diagrams/04-tls-certificate-chains/06-6-3-why-the-browser-showed-a-padlock.svg)](/diagrams/04-tls-certificate-chains/06-6-3-why-the-browser-showed-a-padlock.svg)

(Windows' built-in TLS stack can also fetch missing intermediates, so a test from a Windows machine can pass too. **Test from the same OS and library your app uses.**)

**2. Our browser wasn't even seeing the real certificate.** Many companies run a **TLS-inspection proxy**: it decrypts your web traffic, inspects it, and re-encrypts it with a certificate issued by the company's own CA, which is installed on company laptops. When we clicked the padlock, the issuer shown was the proxy's CA, not DigiCert. We were looking at the proxy's certificate, not the server's.

[![Diagram: 6.3 Why the browser showed a padlock (2 of 2)](/diagrams/04-tls-certificate-chains/07-6-3-why-the-browser-showed-a-padlock.svg)](/diagrams/04-tls-certificate-chains/07-6-3-why-the-browser-showed-a-padlock.svg)

Lesson: **to check a server's certificate, use `openssl s_client` from a machine on the same path as your app**, not a browser screenshot.

### 6.4 The fix

The fix belonged on the server: configure it to send the intermediate along with the leaf. It's a small change, but it's on *their* server, so the job on our side was to hand over clear evidence: the `s_client` output, the missing intermediate's name, and the link to download it from the CA.

---

## Part 7: Where certificates live, and how to configure them

### 7.1 Two sides, two jobs

[![Diagram: 7.1 Two sides, two jobs](/diagrams/04-tls-certificate-chains/08-7-1-two-sides-two-jobs.svg)](/diagrams/04-tls-certificate-chains/08-7-1-two-sides-two-jobs.svg)

- The **server** holds its leaf certificate, its **private key**, and the intermediates it must send.
- The **client** holds a **trust store** of root CAs. It normally shouldn't need anything else.

| Platform | Where the server certificate lives | Where intermediates come from |
|---|---|---|
| IIS (Windows) | Local Computer → Personal, bound to the site by thumbprint | The **Intermediate Certification Authorities** store on that machine. IIS builds the chain it sends from the local stores. **If the intermediate isn't there, IIS sends only the leaf.** |
| nginx | `ssl_certificate` file | Must be **in the same file**, after the leaf |
| Apache 2.4.8+ | `SSLCertificateFile` | In the same file, after the leaf |
| Azure Key Vault | Certificate object (key + cert + secret) | Included if you import a PFX/PEM containing the chain; CA-integrated issuance includes it |
| Azure Application Gateway / App Service | Uploaded PFX or a Key Vault reference | Whatever chain is inside the PFX / Key Vault secret |

Our failing server's response headers said `Server: Microsoft-IIS/10.0`. That fits the classic IIS story: the certificate was installed, but its intermediate wasn't in the machine's Intermediate store.

### 7.2 Fix it on IIS

On the server, as an administrator:

```powershell
# Download the intermediate from the CA (the URL is in the leaf's AIA field),
# then put it in the machine's Intermediate Certification Authorities store.
Import-Certificate -FilePath .\DigiCertGlobalG2TLSRSASHA2562020CA1-1.crt `
  -CertStoreLocation Cert:\LocalMachine\CA

# Restart so the chain is rebuilt.
iisreset
```

Then run the `s_client` check again from a client machine and look for certificate `1`.

To check a certificate's chain on Windows itself:

```powershell
certutil -verify -urlfetch .\leaf.cer
```

### 7.3 Fix it on nginx or Apache

Concatenate the leaf, then the intermediates, into one PEM file. Order matters: **leaf first.**

```bash
# If the intermediate came as DER (binary), convert it to PEM first
openssl x509 -inform der -in intermediate.crt -out intermediate.pem

cat leaf.pem intermediate.pem > fullchain.pem
```

```nginx
ssl_certificate     /etc/nginx/certs/fullchain.pem;   # leaf, then intermediate(s)
ssl_certificate_key /etc/nginx/certs/privkey.pem;
```

### 7.4 Fix it in Azure (Key Vault, Application Gateway, App Service)

Azure services serve whatever chain is inside the certificate you give them. Build a PFX that **includes** the intermediate:

```bash
openssl pkcs12 -export -out site-fullchain.pfx \
  -inkey privkey.pem -in leaf.pem -certfile intermediate.pem
```

Import it into Key Vault, and point Application Gateway or App Service at it:

```bash
az keyvault certificate import --vault-name my-kv --name site-cert \
  --file site-fullchain.pfx --password "<pfx-password>"
```

When the certificate is renewed, the new one may be issued by a **different intermediate**. Re-check the chain after every renewal.

### 7.5 Same lesson, another day: webhooks

Machine clients are strict, and that applies to services calling **you** too. Months later, Azure Event Grid couldn't deliver phone-call webhooks to one of our endpoints. Its delivery metrics showed `SecureFailure` (a TLS problem), while browsers opened the same site without complaint. By the time we checked, the endpoint was serving a full chain again, so we never proved exactly what had changed. But the pattern was the same: **when a machine client reports a TLS failure and browsers say everything is fine, check the chain first.**

---

## Part 8: Fixes that aren't fixes

When the deadline is close, these all "work". Here's why not to ship them.

| "Fix" | What it really does |
|---|---|
| `verify=False` (Python), `curl -k`, `NODE_TLS_REJECT_UNAUTHORIZED=0` | Turns off **authentication**. Anyone in the middle can pose as the server, and you'll send them your bearer token. |
| Trusting the leaf certificate itself on the client ("pinning" it) | Works until the next renewal, then breaks in production with no warning. |
| Adding the missing intermediate to your client's trust bundle | Works and keeps verification on, but it fixes the problem for **one** client, hides it from everyone else, and breaks if the server switches intermediates. |

If you truly can't wait for the server owner, the third option is the least bad, **as a documented, temporary workaround with a ticket to remove it**:

```python
import ssl

import certifi
import httpx

ctx = ssl.create_default_context(cafile=certifi.where())
ctx.load_verify_locations(cafile="digicert-g2-intermediate.pem")  # TEMPORARY: see ticket 1234
client = httpx.Client(verify=ctx)
```

Verification stays on: the client still checks the path all the way to a trusted root, signatures, dates and host name. You've only supplied the missing piece yourself.

---

## Part 9: Certificate hygiene checklist

**If you run a server:**

- [ ] Send the **full chain** (leaf + intermediates, no root).
- [ ] Verify with `openssl s_client` from a **non-browser client**, after every install and every renewal.
- [ ] Make sure the SAN list covers every host name clients use.
- [ ] Automate renewal and monitor expiry. Public TLS certificate lifetimes are shrinking: the maximum dropped to 200 days in March 2026, and is scheduled to fall to 100 days in 2027 and 47 days in 2029. Manual renewal won't keep up.
- [ ] Keep private keys in a vault (Azure Key Vault, an HSM), not on file shares or in email.
- [ ] Allow TLS 1.2 and 1.3 only.

**If you write clients:**

- [ ] Never ship `verify=False` or its cousins.
- [ ] Know which trust store your runtime uses (OS store, certifi, Java cacerts, Node's bundle).
- [ ] When TLS fails, capture the exact error. "unable to get local issuer certificate" almost always means a missing intermediate. "certificate has expired" and "hostname mismatch" mean what they say.
- [ ] Debug from the same network path and OS as the app, not from a laptop behind a TLS-inspection proxy.

<details>
<summary>Error message decoder</summary>

| Error | Usual cause |
|---|---|
| `unable to get local issuer certificate` (OpenSSL 20, curl 60) | Missing intermediate, or a private CA root the client doesn't have |
| `unable to verify the first certificate` (21) | Server sent only the leaf |
| `self-signed certificate` / `self-signed certificate in certificate chain` | A private or self-signed CA, or a TLS-inspection proxy |
| `certificate has expired` | Expired leaf or intermediate (or a wrong clock on the client) |
| `hostname mismatch` / `doesn't match` | You connected with a name that isn't in the SAN list (an IP address, or the wrong host name) |
| Event Grid `SecureFailure` | Event Grid couldn't complete TLS with your endpoint: check the chain, protocol versions and expiry |

</details>

---

## Glossary

<details>
<summary>Show all 14 terms</summary>

- **TLS:** Transport Layer Security, the protocol behind HTTPS.
- **Key pair:** a private key (secret) and a public key (shareable).
- **Signature:** proof, checkable with a public key, that the matching private key signed something.
- **ECDHE:** the key-exchange method modern TLS uses to agree on a shared secret.
- **Certificate (X.509):** a signed statement binding a public key to a name.
- **SAN:** Subject Alternative Names, the host names a certificate is valid for.
- **CA:** Certificate Authority, an organization that issues certificates.
- **Root / intermediate / leaf:** the top, middle and bottom of a certificate chain.
- **Trust store:** the set of root CAs a client trusts.
- **AIA:** Authority Information Access, the field with the URL of the issuer's certificate.
- **SNI:** Server Name Indication, the host name the client asks for in its first message.
- **PFX / PKCS#12:** one file holding a certificate, its private key and (ideally) its chain.
- **PEM / DER:** text (Base64) and binary encodings of certificates.
- **TLS inspection:** a proxy that decrypts and re-encrypts traffic with its own certificates.

</details>

---

## Key takeaways

1. TLS gives you confidentiality, integrity and **authentication**. Certificates exist for the third, and turning off verification throws it away.
2. A server must send its **leaf and every intermediate**. Clients only bring roots.
3. Browsers repair missing intermediates with AIA. Your code doesn't. "Works in the browser" proves almost nothing.
4. Check the real chain with `openssl s_client` from the app's own network path, and check it again after every renewal.
5. Debug in layers (DNS, TCP, TLS, HTTP, auth). Knowing which layer fails turns a vague outage into a one-line fix.
