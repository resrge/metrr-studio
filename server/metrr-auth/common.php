<?php
// Metrr Studio sign-in helper for Kick: shared bits.
//
// Included by kick.php and kick-callback.php; not meant to be opened on its own.

declare(strict_types=1);

if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === basename(__FILE__)) {
    http_response_code(404);
    exit;
}

// The secret lives in config.php. Best kept outside the web folder: set METRR_AUTH_CONFIG to its
// path (or keep it here; .htaccess blocks it from being downloaded on Apache).
$config = require (getenv('METRR_AUTH_CONFIG') ?: __DIR__ . '/config.php');
if (empty($config['kick_client_id']) || empty($config['kick_client_secret']) || empty($config['callback_url'])) {
    http_response_code(500);
    exit('Metrr auth is not set up yet (config.php).');
}

const KICK_TOKEN_URL = 'https://id.kick.com/oauth/token';
// Metrr listens here for the code during a sign-in (and only then).
const METRR_LOCAL = 'http://127.0.0.1:47821/callback';

header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
header('Cache-Control: no-store');

/** Codes, states and tokens are URL-safe tokens; anything else is refused. */
function token_param(string $v, int $max = 4096): ?string
{
    return ($v !== '' && strlen($v) <= $max && preg_match('/^[A-Za-z0-9._~\-]+$/', $v)) ? $v : null;
}

function json_out(int $status, array $body): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($body, JSON_UNESCAPED_SLASHES);
    exit;
}

function page(string $message): void
{
    header('Content-Type: text/html; charset=utf-8');
    $m = htmlspecialchars($message, ENT_QUOTES, 'UTF-8');
    echo "<!doctype html><meta charset=\"utf-8\"><title>Metrr Studio</title>"
        . "<body style=\"font:16px system-ui;background:#0d0f13;color:#e6e9ef;display:grid;place-items:center;height:90vh\"><div>$m</div></body>";
    exit;
}

/** A little brake so the endpoint can't be hammered (per IP, per minute). */
function rate_limit(int $perMinute): void
{
    $ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
    $file = sys_get_temp_dir() . '/metrr-auth-' . hash('sha256', $ip . date('YmdHi')) . '.n';
    $n = (int) @file_get_contents($file) + 1;
    @file_put_contents($file, (string) $n, LOCK_EX);
    if ($n > $perMinute) json_out(429, ['error' => 'slow_down', 'message' => 'Too many requests. Try again in a minute.']);
}

/** Ask Kick for tokens, adding our client ID + secret. Passes Kick's answer straight back. */
function kick_token(array $params, array $config): void
{
    $params['client_id'] = $config['kick_client_id'];
    $params['client_secret'] = $config['kick_client_secret'];
    $ch = curl_init($config['kick_token_url'] ?? KICK_TOKEN_URL); // override only for tests
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => http_build_query($params),
        CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded', 'Accept: application/json'],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 15,
    ]);
    $body = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    // (No curl_close(): it has done nothing since PHP 8.0 and PHP 8.5 warns about it, and a
    // warning printed before the JSON would break the answer.)
    if ($body === false || $status === 0) json_out(502, ['error' => 'unreachable', 'message' => 'Couldn’t reach Kick. Try again.']);
    $json = json_decode((string) $body, true);
    if (!is_array($json)) json_out(502, ['error' => 'bad_response', 'message' => 'Kick sent an unexpected answer.']);
    // Only the token fields go back; nothing about our app.
    $keep = array_intersect_key($json, array_flip(['access_token', 'refresh_token', 'expires_in', 'token_type', 'scope', 'error', 'error_description', 'message']));
    json_out($status >= 200 && $status < 300 ? 200 : 400, $keep);
}
