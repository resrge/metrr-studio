<?php
// Kick sends the browser here after you press "Allow" (register this file's URL as the app's
// Redirect URL). The code is handed straight on to Metrr on your PC; it's useless without the
// verifier only Metrr knows.

declare(strict_types=1);
require __DIR__ . '/common.php';

$code = token_param((string) ($_GET['code'] ?? ''));
$state = token_param((string) ($_GET['state'] ?? ''), 256);
if (!$state) page('Sign-in didn’t work. You can close this tab and try again in Metrr Studio.');
$q = $code ? ['code' => $code, 'state' => $state] : ['state' => $state, 'error' => 'access_denied'];
header('Location: ' . METRR_LOCAL . '?' . http_build_query($q), true, 302);
