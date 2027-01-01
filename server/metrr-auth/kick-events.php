<?php
// Metrr Studio: a streamer's Metrr collects its own channel's Kick alerts here (0.24).
//
//   GET kick-events.php?since=<cursor>   Authorization: Bearer <the streamer's Kick token>
//   → { cursor, events: [{ seq, id, type, at, data }] }
//
// The token is only used to ask Kick whose it is, so each streamer gets only their own channel's
// events. With no `since`, the answer is just the cursor: alerts from before Metrr started aren't
// played again.

declare(strict_types=1);
require __DIR__ . '/kick-events-common.php';

if ($_SERVER['REQUEST_METHOD'] !== 'GET') json_out(405, ['error' => 'method']);
rate_limit(90); // Metrr asks every few seconds

$auth = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '');
$token = preg_match('/^Bearer\s+(\S+)$/i', $auth, $m) ? token_param($m[1]) : null;
if (!$token) json_out(401, ['error' => 'sign_in', 'message' => 'Sign in with Kick in Metrr.']);

/** Which Kick account a token is (asked of Kick, remembered 15 minutes by the token's hash). */
function user_for(array $config, string $token): ?string
{
    $file = data_dir($config) . '/tok-' . hash('sha256', $token) . '.json';
    $c = json_decode((string) @file_get_contents($file), true);
    if (is_array($c) && ($c['until'] ?? 0) > time()) return (string) $c['uid'];
    [$status, $res] = http_get(kick_api($config) . '/public/v1/users', ["Authorization: Bearer $token"]);
    if ($status === 401) return null;
    if ($status !== 200) json_out(502, ['error' => 'unreachable', 'message' => 'Couldn’t reach Kick.']);
    $uid = (string) (json_decode($res, true)['data'][0]['user_id'] ?? '');
    if (!ctype_digit($uid)) return null;
    file_put_contents($file, json_encode(['uid' => $uid, 'until' => time() + 900]), LOCK_EX);
    return $uid;
}

$uid = user_for($config, $token);
if ($uid === null) json_out(401, ['error' => 'sign_in', 'message' => 'Kick didn’t accept the sign-in. Sign in with Kick again in Metrr.']);

$list = with_events($config, $uid);
$cursor = $list ? (int) end($list)['seq'] : 0;
$since = $_GET['since'] ?? '';
if ($since === '' || !ctype_digit((string) $since)) json_out(200, ['cursor' => $cursor, 'events' => []]);
$since = (int) $since;
$events = array_values(array_filter($list, fn ($e) => (int) $e['seq'] > $since));
tidy($config);
json_out(200, ['cursor' => max($cursor, $since), 'events' => $events]);
