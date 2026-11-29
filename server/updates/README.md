# metrrstudio.com/updates

Metrr checks for updates every 6 hours (and from Settings → About): first the GitHub release
(resrge/metrr-studio), then `https://metrrstudio.com/updates/latest.json`. Either one is enough;
having both means updates keep working if one is down.

## Each release

1. On Windows: `.\build-installer.ps1 -Notes "What's new…"` (add `-Publish` to also make the
   GitHub release with the gh CLI).
2. Upload both files from `installer\Output\` to this folder on the server:
   - `MetrrStudio-Setup-<version>-build<date>.exe`
   - `latest.json` (upload it **last**, after the .exe has finished uploading)

`latest.json` looks like:

```json
{ "version": "0.15.1", "build": "20261129", "url": "https://metrrstudio.com/updates/MetrrStudio-Setup-0.15.1-build20261129.exe",
  "sha256": "…", "notes": "…", "date": "2026-11-29" }
```

The app checks the download against `sha256` before installing, so a damaged or tampered file
is never run. Keep a couple of older installers here in case someone needs to roll back.

Copy `.htaccess` from this folder too (Apache): it stops `latest.json` being cached.
On nginx: `location = /updates/latest.json { add_header Cache-Control "no-store"; }`.
