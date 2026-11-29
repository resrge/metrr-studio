# Metrr sign-in helper (Kick)

Streamers sign in to Kick with one click, using **Metrr's** Kick app. Kick needs that app's Client
Secret to finish a sign-in and to refresh it, and a secret can't ship inside a desktop app, so
these two steps run here instead, the way OBS uses auth.obsproject.com. Twitch doesn't need this
(Metrr uses Twitch's device-code sign-in, made for apps without a secret).

The helper stores nothing: no tokens, no accounts, no record of who signed in. Metrr creates the
PKCE verifier itself, so a sign-in code caught on its way is useless to anyone else.

## Files

| File | What |
|---|---|
| `kick-callback.php` | Where Kick sends the browser after "Allow"; hands the code to Metrr on the streamer's PC (`http://127.0.0.1:47821/callback`) |
| `kick.php` | `POST ?action=token` (code + verifier) and `POST ?action=refresh` (refresh token): adds the secret, asks Kick, returns the tokens |
| `common.php` | Shared code (not reachable on its own) |
| `config.example.php` | Copy to `config.php` and fill in |
| `.htaccess` | Blocks `config.php` / `common.php` on Apache |

Needs PHP 8.0+ with curl and HTTPS on the site.

## Set up (once)

1. **Kick app**: kick.com → Settings → Developer → Create app.
   - Redirect URL: `https://metrrstudio.com/auth/kick-callback.php` (wherever you upload this folder).
   - Scopes: `user:read`, `channel:read`, `channel:write`.
2. **Upload** this folder to `https://metrrstudio.com/auth/`.
3. **Config**: copy `config.example.php` to `config.php` and fill in the Client ID, Client Secret and
   the callback URL exactly as registered. Better still, put `config.php` outside the web folder
   and set the `METRR_AUTH_CONFIG` environment variable to its path. Never commit it.
4. **Metrr**: in `app/stream-info.js`, set `DEFAULT_APPS.kickClientId` to the same Client ID and
   `kickHelperUrl` to `https://metrrstudio.com/auth` (already the default).
5. **Twitch** (no server needed): dev.twitch.tv/console → Register your application → Client Type
   **Public**, OAuth Redirect `http://localhost` (unused), turn on **Device Code Grant Flow**, then
   put its Client ID in `DEFAULT_APPS.twitchClientId`. Twitch asks for two-factor sign-in on your
   developer account.

## Check it

```
curl -i -X POST "https://metrrstudio.com/auth/kick.php?action=token"   # 400 invalid_request = up and configured
curl -i https://metrrstudio.com/auth/config.php                         # must be 403
```

If you ever leak the secret, regenerate it on Kick and update `config.php`; streamers stay
signed in until their next refresh fails, then just sign in again.

`test/kick-helper.test.js` runs the whole flow against a fake Kick with PHP's built-in server.
