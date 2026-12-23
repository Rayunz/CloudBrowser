param([switch]$Status)

$ErrorActionPreference = 'Stop'
if ([Console]::IsOutputRedirected) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
}
$names = 'GOOGLE_API_KEY', 'GOOGLE_DEFAULT_CLIENT_ID', 'GOOGLE_DEFAULT_CLIENT_SECRET'

function Read-PrivateValue([string]$prompt) {
    $inputValue = Read-Host $prompt -AsSecureString
    try {
        [System.Net.NetworkCredential]::new('', $inputValue).Password.Trim()
    } finally {
        $inputValue.Dispose()
    }
}

function Show-KeyStatus {
    foreach ($name in $names) {
        $configured = [Environment]::GetEnvironmentVariable($name, 'User')
        $state = if ($configured) { 'задано' } else { 'не задано' }
        Write-Host "${name}: $state"
    }
}

Write-Host 'CloudBrowser | Google API — переменные текущего пользователя Windows'
if ($Status) {
    Show-KeyStatus
    return
}

Write-Host 'Создать ключи: https://console.cloud.google.com/apis/credentials'
Write-Host 'Ввод скрыт. Эти переменные также доступны другим приложениям пользователя.'
$apiKey = Read-PrivateValue 'API key'
if (!$apiKey -or $apiKey -notmatch '^[A-Za-z0-9_-]+$') {
    throw 'Введите ключ API без кавычек и пробелов. Изменений нет.'
}

$clientId = Read-PrivateValue 'OAuth Client ID (Desktop app). Enter — оставить параметры OAuth как есть'
if ($clientId) {
    if ($clientId -notmatch '^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$') {
        throw 'Проверьте Client ID приложения Desktop app. Изменений нет.'
    }
    $clientSecret = Read-PrivateValue 'OAuth Client secret'
    if (!$clientSecret -or $clientSecret -match '\s') {
        throw 'Нужен Client secret из того же приложения. Изменений нет.'
    }
    [Environment]::SetEnvironmentVariable('GOOGLE_DEFAULT_CLIENT_ID', $clientId, 'User')
    [Environment]::SetEnvironmentVariable('GOOGLE_DEFAULT_CLIENT_SECRET', $clientSecret, 'User')
}
[Environment]::SetEnvironmentVariable('GOOGLE_API_KEY', $apiKey, 'User')
Show-KeyStatus
Write-Host 'Полностью закройте CloudBrowser и запустите его заново из Проводника.'
