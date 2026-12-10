# Загрузка установщика NetLoom с проверкой SHA-256.
# Вызывается установщиком NetAdmin Desk, только если пользователь отметил «Также установить браузер NetLoom».
#
# Два режима:
#   -Resolve -Out <файл.ini>  — узнать на GitHub последнюю версию NetLoom: адрес установщика для Windows,
#                               его SHA-256 (из сведений релиза) и размер. Результат — INI-файл [netloom].
#   -Url -Sha256 -Out <файл>  — скачать установщик и сохранить, только если контрольная сумма совпала.
#
# Коды выхода: 0 — готово; 2 — нет связи с GitHub или не удалось скачать; 3 — контрольная сумма не совпала
#              (файл удалён); 4 — неверные параметры; 5 — непредвиденная ошибка (текст — в журнале);
#              6 — в последнем релизе нет установщика для Windows или его контрольной суммы.
# -Log — журнал (дописывается), чтобы причину было видно и при тихой установке.
param(
  [switch]$Resolve,
  [string]$Url = '',
  [string]$Sha256 = '',
  [Parameter(Mandatory = $true)][string]$Out,
  [long]$ExpectedBytes = 0,
  [string]$Log = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Say([string]$Text) {
  Write-Output $Text
  # Журнал в UTF-16, как и строки, которые дописывает установщик NSIS (BOM он уже записал)
  if ($Log) { try { Add-Content -LiteralPath $Log -Value $Text -Encoding Unicode } catch { } }
}

function Remove-Download {
  if (Test-Path -LiteralPath $Out) { Remove-Item -LiteralPath $Out -Force -ErrorAction SilentlyContinue }
}

# Любая непредвиденная ошибка — в журнал с текстом, а не молчаливый код 1
trap {
  Say ('Непредвиденная ошибка: ' + $_.Exception.Message)
  Remove-Download
  exit 5
}

# Только встроенные средства .NET и базовые команды: Get-FileHash и другие команды из модулей-сценариев
# не используются — при запуске из PowerShell 7 Windows PowerShell 5.1 наследует чужие пути модулей
# (PSModulePath) и не может их загрузить.
Say ('PowerShell {0}, {1}-битный' -f $PSVersionTable.PSVersion, $(if ([Environment]::Is64BitProcess) { 64 } else { 32 }))

# GitHub принимает только TLS 1.2 и новее; в Windows PowerShell 5.1 его иногда нужно включить явно
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

function New-Request([string]$Address, [int]$TimeoutMs) {
  $r = [Net.WebRequest]::Create($Address)
  $r.UserAgent = 'NetAdminDesk-Setup'
  $r.Timeout = $TimeoutMs
  $r.ReadWriteTimeout = $TimeoutMs
  # Прокси берётся из настроек Windows, вход на прокси — под текущим пользователем
  if ($r.Proxy) { $r.Proxy.Credentials = [Net.CredentialCache]::DefaultCredentials }
  return $r
}

function Get-Text([string]$Address, [hashtable]$Headers) {
  $r = New-Request $Address 15000
  foreach ($k in $Headers.Keys) { if ($k -eq 'Accept') { $r.Accept = $Headers[$k] } else { $r.Headers[$k] = $Headers[$k] } }
  $resp = $r.GetResponse()
  try {
    $reader = [IO.StreamReader]::new($resp.GetResponseStream(), [Text.Encoding]::UTF8)
    return $reader.ReadToEnd()
  } finally { $resp.Close() }
}

if ($Resolve) {
  # Последний релиз NetLoom: версия, установщик для Windows x64 и его SHA-256
  $headers = @{ 'Accept' = 'application/vnd.github+json' }
  # Только в CI сборки NetAdmin Desk: токен снимает ограничение GitHub на число запросов
  if ($env:NETADMINDESK_GITHUB_TOKEN) { $headers['Authorization'] = 'Bearer ' + $env:NETADMINDESK_GITHUB_TOKEN }
  try {
    $json = Get-Text 'https://api.github.com/repos/uproxe/NetLoom/releases/latest' $headers
  } catch {
    Say ('Не удалось узнать последнюю версию NetLoom на GitHub: ' + $_.Exception.Message)
    exit 2
  }
  # Разбор JSON средствами .NET (без командлетов модулей — см. выше про PSModulePath)
  [void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions')
  $ser = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
  $ser.MaxJsonLength = 20MB
  $rel = $ser.DeserializeObject($json)
  $ver = ([string]$rel['tag_name']) -replace '^v', ''
  if ($ver -notmatch '^\d+\.\d+\.\d+$') { Say ('Непонятная версия в релизе NetLoom: ' + $rel['tag_name']); exit 6 }
  $assets = @($rel['assets'])
  function Find-Asset([string]$Pattern) {
    foreach ($a in $assets) { if ([string]$a['name'] -match $Pattern) { return $a } }
    return $null
  }
  $exe = Find-Asset '^NetLoom-[\d.]+-windows-x64-setup\.exe$'
  if (-not $exe) { $exe = Find-Asset 'windows.*x64.*\.exe$' }
  if (-not $exe) { Say ('В релизе NetLoom ' + $ver + ' нет установщика для Windows x64'); exit 6 }
  $name = [string]$exe['name']
  # Контрольная сумма: из сведений GitHub о файле (digest) или из файла <имя>.sha256 рядом
  $sum = ''
  if ([string]$exe['digest'] -match '^sha256:([0-9a-fA-F]{64})$') { $sum = $Matches[1] }
  if (-not $sum) {
    $side = Find-Asset ('^' + [regex]::Escape($name + '.sha256') + '$')
    if ($side) {
      try { $t = Get-Text ([string]$side['browser_download_url']) @{} } catch { $t = '' }
      if ($t -match '([0-9a-fA-F]{64})') { $sum = $Matches[1] }
    }
  }
  if (-not $sum) { Say ('Для ' + $name + ' в релизе нет контрольной суммы — без проверки файл не скачивается'); exit 6 }
  $bytes = [long]$exe['size']
  $ini = @('[netloom]', ('version=' + $ver), ('url=' + [string]$exe['browser_download_url']), ('sha256=' + $sum.ToLowerInvariant()), ('bytes=' + $bytes), ('sizemb=' + [math]::Round($bytes / 1MB)))
  [IO.File]::WriteAllLines($Out, [string[]]$ini, [Text.Encoding]::ASCII)
  Say ('Последняя версия NetLoom: ' + $ver + ' (' + $name + ', ' + [math]::Round($bytes / 1MB) + ' МБ)')
  exit 0
}

if ($Url -notmatch '^https://') { Say 'Адрес загрузки должен начинаться с https://'; exit 4 }
if ($Sha256 -notmatch '^[0-9a-fA-F]{64}$') { Say 'Неверная контрольная сумма в установщике'; exit 4 }

# Защита от бесконечной загрузки: не больше двойного ожидаемого размера
$limit = if ($ExpectedBytes -gt 0) { $ExpectedBytes * 2 } else { 1GB }

Remove-Download
$resp = $null; $in = $null; $fs = $null
$sha = [Security.Cryptography.SHA256]::Create()
try {
  $req = New-Request $Url 60000
  $req.Timeout = 30000
  $resp = $req.GetResponse()
  $total = $resp.ContentLength
  $in = $resp.GetResponseStream()
  $fs = [IO.File]::Create($Out)
  $buf = New-Object byte[] 262144
  $done = 0L
  $nextPct = 10
  while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
    $fs.Write($buf, 0, $n)
    [void]$sha.TransformBlock($buf, 0, $n, $null, 0)
    $done += $n
    if ($done -gt $limit) { throw 'файл намного больше ожидаемого' }
    if ($total -gt 0) {
      $pct = [math]::Floor(100 * $done / $total)
      if ($pct -ge $nextPct) {
        Say ('  загружено {0} % ({1} из {2} МБ)' -f $pct, [math]::Round($done / 1MB), [math]::Round($total / 1MB))
        $nextPct = $pct - ($pct % 10) + 10
      }
    }
  }
  $fs.Close(); $fs = $null
} catch {
  if ($fs) { $fs.Close() }
  if ($in) { $in.Close() }
  if ($resp) { $resp.Close() }
  Remove-Download
  Say ('Не удалось скачать: ' + $_.Exception.Message)
  exit 2
}
$in.Close()
$resp.Close()

[void]$sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
$actual = -join ($sha.Hash | ForEach-Object { $_.ToString('x2') })
if ($actual -ne $Sha256) {
  Remove-Download
  Say ('Контрольная сумма не совпала: ожидалась {0}, получена {1}' -f $Sha256.ToLowerInvariant(), $actual.ToLowerInvariant())
  exit 3
}
Say 'Контрольная сумма SHA-256 совпадает.'
exit 0
