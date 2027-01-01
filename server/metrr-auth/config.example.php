<?php
// Copy to config.php and fill in from kick.com → Settings → Developer → your app.
// Never commit config.php or put it anywhere it can be downloaded.
return [
    'kick_client_id' => 'YOUR_KICK_CLIENT_ID',
    'kick_client_secret' => 'YOUR_KICK_CLIENT_SECRET',
    // This folder's kick-callback.php, exactly as registered as the app's Redirect URL.
    'callback_url' => 'https://metrrstudio.com/auth/kick-callback.php',
    // Kick alerts (0.24): where channels' last few minutes of alerts are kept. Optional; outside the
    // web folder. Default: a "metrr-kick" folder in the system temp folder.
    // 'data_dir' => '/home/you/metrr-kick',
];
