<?php
// Metrr Studio Kick alerts relay: shared bits for kick-webhook.php and kick-events.php (0.24).
//
// Kick only delivers follows, subs, gifts and Kicks to a public web address (a webhook), which a
// desktop app doesn't have. Kick sends them here; Metrr asks for its own channel's every few seconds.
//
// What's kept, and for how long: each channel's last few minutes of these events (who followed,
// subbed or gifted, and how much), in a small file per channel, deleted after 10 minutes. Plus, for
// 15 minutes, which Kick account a token belongs to (stored as a hash of the token, never the
// token). Nothing else.

declare(strict_types=1);

if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === basename(__FILE__)) {
    http_response_code(404);
    exit;
}

require __DIR__ . '/common.php';

const KICK_EVENTS = ['channel.followed', 'channel.subscription.new', 'channel.subscription.renewal', 'channel.subscription.gifts', 'kicks.gifted'];
const KEEP_SECONDS = 600;
const KEEP_EVENTS = 200;

function kick_api(array $config): string
{
    return rtrim($config['kick_api_url'] ?? 'https://api.kick.com', '/'); // override only for tests
}

/** Where the event files live: config 'data_dir', else a folder in the system's temp. */
function data_dir(array $config): string
{
    $dir = $config['data_dir'] ?? (sys_get_temp_dir() . '/metrr-kick');
    if (!is_dir($dir)) @mkdir($dir, 0700, true);
    return $dir;
}

function http_get(string $url, array $headers = []): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_HTTPHEADER => array_merge(['Accept: application/json'], $headers),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 10,
    ]);
    $body = curl_exec($ch);
    return [(int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE), $body === false ? '' : (string) $body];
}

/** One channel's event file: [{ seq, id, type, at, data }]. */
function channel_file(array $config, string $userId): string
{
    return data_dir($config) . '/ch-' . preg_replace('/\D/', '', $userId) . '.json';
}

/** Read-modify-write a channel's events under a lock, dropping old ones. Returns the list. */
function with_events(array $config, string $userId, ?callable $change = null): array
{
    $fh = fopen(channel_file($config, $userId), 'c+');
    if (!$fh) return [];
    flock($fh, $change ? LOCK_EX : LOCK_SH);
    $list = json_decode((string) stream_get_contents($fh), true);
    if (!is_array($list)) $list = [];
    $cutoff = time() - KEEP_SECONDS;
    $list = array_values(array_filter($list, fn ($e) => is_array($e) && ($e['at'] ?? 0) >= $cutoff));
    if ($change) {
        $list = $change($list);
        $list = array_slice($list, -KEEP_EVENTS);
        ftruncate($fh, 0);
        rewind($fh);
        fwrite($fh, json_encode($list, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        fflush($fh);
    }
    flock($fh, LOCK_UN);
    fclose($fh);
    return $list;
}

/** Remove channels' files nobody has touched for a while (now and then). */
function tidy(array $config): void
{
    if (random_int(1, 50) !== 1) return;
    foreach (glob(data_dir($config) . '/{ch,tok}-*.json', GLOB_BRACE) ?: [] as $f) {
        if (@filemtime($f) < time() - KEEP_SECONDS * 2) @unlink($f);
    }
}
