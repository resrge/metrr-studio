<?php
// Metrr Studio sign-in helper for Kick.
//
// Kick needs the app's Client Secret to finish a sign-in and to refresh it, and a secret can't
// ship inside a desktop app (anyone could pull it out). This keeps the secret on your server and
// does just those two steps. It stores nothing: no tokens, no accounts, no record of who signed in.
//
//   POST kick.php?action=token    code, code_verifier   → Kick tokens (JSON)
//   POST kick.php?action=refresh  refresh_token         → Kick tokens (JSON)
//
// (kick-callback.php is where Kick sends the browser.) Metrr makes the PKCE verifier itself, so a
// code caught on the way is useless to anyone else. Setup: README.md next to this file.

declare(strict_types=1);
require __DIR__ . '/common.php';

$action = $_GET['action'] ?? '';
if ($_SERVER['REQUEST_METHOD'] !== 'POST') json_out(405, ['error' => 'method']);

switch ($action) {
    case 'token':
        rate_limit(20);
        $code = token_param((string) ($_POST['code'] ?? ''));
        $verifier = token_param((string) ($_POST['code_verifier'] ?? ''), 128);
        if (!$code || !$verifier || strlen($verifier) < 43) json_out(400, ['error' => 'invalid_request']);
        kick_token([
            'grant_type' => 'authorization_code',
            'code' => $code,
            'code_verifier' => $verifier,
            'redirect_uri' => $config['callback_url'],
        ], $config);

    case 'refresh':
        rate_limit(30);
        $refresh = token_param((string) ($_POST['refresh_token'] ?? ''));
        if (!$refresh) json_out(400, ['error' => 'invalid_request']);
        kick_token(['grant_type' => 'refresh_token', 'refresh_token' => $refresh], $config);

    default:
        json_out(404, ['error' => 'not_found']);
}
