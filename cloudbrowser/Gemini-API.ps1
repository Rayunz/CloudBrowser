param([switch]$Status, [switch]$Remove)

$ErrorActionPreference = 'Stop'
if ([Console]::IsOutputRedirected) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
}
$name = 'GEMINI_API_KEY'
if ($Status) {
    if ([Environment]::GetEnvironmentVariable($name, 'User')) {
        Write-Host 'Gemini API: ключ задан'
    } else {
        Write-Host 'Gemini API: ключ не задан'
    }
    return
}
if ($Remove) {
    [Environment]::SetEnvironmentVariable($name, $null, 'User')
    Write-Host 'Ключ Gemini удалён. Перезапустите CloudBrowser.'
    return
}
Write-Host 'CloudBrowser | Gemini API — https://aistudio.google.com/apikey'
Write-Host 'Скрытый ввод. Ключ хранится в переменной среды текущего пользователя Windows.'
Write-Host 'Другие приложения этого пользователя также могут прочитать переменную.'
while ($true) {
    $secret = Read-Host 'Ключ Gemini API (Enter — оставить текущий)' -AsSecureString
    try {
        $value = [System.Net.NetworkCredential]::new('', $secret).Password.Trim()
        if (!$value) { return }
        # AI Studio authorization keys include a dot after AQ.
        if ($value -cnotmatch '\A[a-zA-Z0-9_.-]{1,512}\z') {
            Write-Host 'Скопируйте только ключ из AI Studio, без кавычек, пробелов и GEMINI_API_KEY=.' -ForegroundColor Yellow
            continue
        }
        [Environment]::SetEnvironmentVariable($name, $value, 'User')
        Write-Host 'Ключ сохранён. Закройте все окна CloudBrowser и запустите браузер из Проводника.'
        return
    } finally {
        $secret.Dispose()
        $value = $null
    }
}
