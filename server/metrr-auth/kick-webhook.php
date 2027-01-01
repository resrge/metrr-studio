<?php
// Metrr Studio: where Kick delivers follows, subs, gifts and Kicks (0.24). Set this file's address as
// the Webhook URL of Metrr's Kick app. Every delivery is checked against Kick's signature, then kept
// a few minutes for that channel's Metrr to collect (kick-events.php).

declare(strict_types=1);
require __DIR__ . '/kick-events-common.php';

if ($_SERVER['REQUEST_METHOD'] !== 'POST') json_out(405, ['error' => 'method']);

$body = (string) file_get_contents('php://input');
$id = (string) ($_SERVER['HTTP_KICK_EVENT_MESSAGE_ID'] ?? '');
$ts = (string) ($_SERVER['HTTP_KICK_EVENT_MESSAGE_TIMESTAMP'] ?? '');
$sig = (string) ($_SERVER['HTTP_KICK_EVENT_SIGNATURE'] ?? '');
$type = (string) ($_SERVER['HTTP_KICK_EVENT_TYPE'] ?? '');
if ($id === '' || $ts === '' || $sig === '' || strlen($body) > 65536) json_out(400, ['error' => 'invalid_request']);

/** Kick's public key: fetched, kept a day, fetched again (at most every 5 minutes) when a signature fails. */
function public_key(array $config, bool $fresh = false): ?string
{
    $file = data_dir($config) . '/kick-public-key.pem';
    $age = @filemtime($file);
    if (!$fresh && $age && $age > time() - 86400) return (string) file_get_contents($file);
    if ($fresh && $age && $age > time() - 300) return null; // just fetched; don't hammer Kick
    [$status, $res] = http_get(kick_api($config) . '/public/v1/public-key');
    if ($status !== 200) return $age ? (string) file_get_contents($file) : null;
    $pem = str_starts_with(ltrim($res), '-----BEGIN') ? $res : (json_decode($res, true)['data']['public_key'] ?? '');
    if (!str_contains((string) $pem, 'PUBLIC KEY')) return null;
    file_put_contents($file, $pem, LOCK_EX);
    return $pem;
}

function signed(string $pem, string $id, string $ts, string $body, string $sig): bool
{
    $key = openssl_pkey_get_public($pem);
    $raw = base64_decode($sig, true);
    return $key && $raw !== false && openssl_verify("$id.$ts.$body", $raw, $key, OPENSSL_ALGO_SHA256) === 1;
}

$pem = public_key($config);
if (!$pem || !signed($pem, $id, $ts, $body, $sig)) {
    $pem = public_key($config, true);
    if (!$pem || !signed($pem, $id, $ts, $body, $sig)) json_out(401, ['error' => 'bad_signature']);
}
// Old deliveries replayed later are ignored (Kick retries within minutes).
$when = strtotime($ts);
if ($when === false || abs(time() - $when) > KEEP_SECONDS) json_out(200, ['ok' => true, 'kept' => false]);
if (!in_array($type, KICK_EVENTS, true)) json_out(200, ['ok' => true, 'kept' => false]);

$data = json_decode($body, true);
$channel = (string) ($data['broadcaster']['user_id'] ?? '');
if (!is_array($data) || !ctype_digit($channel)) json_out(400, ['error' => 'invalid_request']);
// Pictures aren't needed for alerts; drop them so the files stay small.
array_walk_recursive($data, function (&$v, $k) { if ($k === 'profile_picture') $v = null; });

with_events($config, $channel, function (array $list) use ($id, $type, $data) {
    foreach ($list as $e) if ($e['id'] === $id) return $list; // a retry we already have
    $last = $list ? (int) end($list)['seq'] : 0;
    $list[] = ['seq' => max($last + 1, (int) (microtime(true) * 1000)), 'id' => $id, 'type' => $type, 'at' => time(), 'data' => $data];
    return $list;
});
tidy($config);
json_out(200, ['ok' => true]);
