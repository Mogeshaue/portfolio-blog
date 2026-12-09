# Blog sync

Blog posts are written in [Mogeshaue/Blogs-dev](https://github.com/Mogeshaue/Blogs-dev) and copied into this site automatically. Edit posts there, not in `src/content/blog/` here: the next sync overwrites changes made here. The Blogs-dev README explains how to write a post.

## How it works

```
push to Blogs-dev main
  -> Blogs-dev: .github/workflows/trigger-portfolio-sync.yml   (sends "blog-update"; needs PAT_TOKEN)
  -> here:      .github/workflows/sync-blogs.yml
                  published posts -> src/content/blog/
                  diagrams        -> public/diagrams/
                  commits to main
  -> Vercel deploys main
```

- The sync mirrors Blogs-dev: a post deleted there is deleted here. Anything in Blogs-dev's `drafts/` folder is skipped.
- If nothing changed, nothing is committed.
- It also runs every day at midnight UTC. To run it by hand: **Actions > Sync blogs from Blogs-dev > Run workflow**.

## The PAT_TOKEN secret

Blogs-dev needs a token that can reach this repo to send the trigger. When the token expires, the **Trigger Portfolio Sync** run in Blogs-dev fails with "Bad credentials". New posts then only appear after the daily run.

To renew it:

1. GitHub > **Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token**.
2. **Repository access:** Only select repositories > `portfolio-blog`.
3. **Permissions:** Contents > **Read and write**.
4. Choose an expiry date and note it somewhere.
5. In Blogs-dev, open **Settings > Secrets and variables > Actions** and update `PAT_TOKEN` with the new token. From a terminal: `gh secret set PAT_TOKEN -R Mogeshaue/Blogs-dev`, then paste the token.
6. Test it: Blogs-dev > **Actions > Trigger Portfolio Sync > Run workflow**.

## Previewing locally

`./sync-blogs.ps1` pulls `../Blogs-dev` and copies its posts and diagrams here. Then run `npm run dev`. The script doesn't delete posts that were removed from Blogs-dev.

## Vercel

Production deploys from `main`. This repository's root is the Astro project, so the Vercel project's Root Directory is the repository root. Build settings come from `vercel.json`.
