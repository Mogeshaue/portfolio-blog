# Blog Sync Script
# Copies published posts and diagrams from your local Blogs-dev clone into this site,
# so `npm run dev` shows them. The live site is synced by .github/workflows/sync-blogs.yml.

$blogsDevPath = "c:\Users\mokes\iQube-Projects\portfolio\Blogs-dev"
$portfolioPath = "c:\Users\mokes\iQube-Projects\portfolio\Astro-template"

Write-Host "Syncing blogs from Blogs-dev..." -ForegroundColor Cyan

# Clone Blogs-dev next to this site if it isn't there yet
if (!(Test-Path $blogsDevPath)) {
    Write-Host "Blogs-dev not found. Cloning..." -ForegroundColor Yellow
    git clone https://github.com/Mogeshaue/Blogs-dev.git $blogsDevPath
}

# Pull latest changes from Blogs-dev
Write-Host "Pulling latest posts..." -ForegroundColor Cyan
git -C $blogsDevPath pull

# Posts are either <slug>.md files or <slug>\index.md folders; drafts are skipped
Write-Host "Copying posts..." -ForegroundColor Cyan
$blogDest = "$portfolioPath\src\content\blog\"
Get-ChildItem -Path "$blogsDevPath\src\content\blog" | ForEach-Object {
    if ($_.Name -ne "drafts") {
        Write-Host "  $($_.Name)" -ForegroundColor Green
        Copy-Item -Path $_.FullName -Destination $blogDest -Recurse -Force
    }
}

# Diagrams, one folder per post
Write-Host "Copying diagrams..." -ForegroundColor Cyan
$diagramDest = "$portfolioPath\public\diagrams\"
New-Item -ItemType Directory -Force $diagramDest | Out-Null
if (Test-Path "$blogsDevPath\public\diagrams") {
    Get-ChildItem -Path "$blogsDevPath\public\diagrams" -Directory | ForEach-Object {
        Copy-Item -Path $_.FullName -Destination $diagramDest -Recurse -Force
    }
}

Write-Host "Blog sync complete." -ForegroundColor Green
Write-Host ""
Write-Host "Blog posts in portfolio:" -ForegroundColor Cyan
Get-ChildItem -Path "$portfolioPath\src\content\blog" | Select-Object Name | Format-Table
