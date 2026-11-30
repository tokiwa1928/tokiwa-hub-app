# FONTSYNC-1: Box の「Hubフォント」フォルダにあるフォントを、このパソコンに必ず入れる（毎日＋ログオン時）
#   入れ方（1 回だけ）:  powershell -ExecutionPolicy Bypass -File font-sync.ps1 -Install
#   フォルダが別の場所なら: ... -Install -Source "D:\Box\Hubフォント"
#   Hub に結果を知らせる:  ... -Install -Key （Hub の画面に出る合言葉）
#   やめるとき:           powershell -ExecutionPolicy Bypass -File font-sync.ps1 -Uninstall
# 管理者権限は使わない（このユーザーのフォントとして入れる）。Box 側のフォルダには何も書かない。
param([switch]$Install, [switch]$Uninstall, [string]$Source = "", [string]$Key = "")
$ErrorActionPreference = 'Stop'
$Home2   = Join-Path $env:LOCALAPPDATA 'TokiwaFontSync'
$FontDir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Fonts'
$RegKey  = 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts'
$ListF   = Join-Path $Home2 'installed.txt'
$LogF    = Join-Path $Home2 'log.txt'
$CfgF    = Join-Path $Home2 'source.txt'
$KeyF    = Join-Path $Home2 'key.txt'
$Hub     = 'https://script.google.com/macros/s/AKfycbw9-8Nnq3jV9lCDUEf7JOvQM_yAy1ZYnOIab-TYP3TZ-BtH7RosxKSeXmr-FvkxMVhv/exec'
$Task    = 'TokiwaFontSync'
$Ext     = '.ttf', '.otf', '.ttc', '.otc'
New-Item -ItemType Directory -Force -Path $Home2, $FontDir | Out-Null
# FONTSYNC-2: 結果を Tokiwa Hub に知らせる（合言葉があるときだけ。届かなくてもフォントの確認は続ける）
function Report($fonts, $a, $u, $r, $f, $note) {
  $k = $Key; if (-not $k -and (Test-Path $KeyF)) { $k = (Get-Content $KeyF -Encoding UTF8 | Select-Object -First 1) }
  if (-not $k) { return }
  try {
    $os = (Get-CimInstance Win32_OperatingSystem).Caption
    $q = 'action=fontSyncReport&key={0}&pc={1}&user={2}&os={3}&fonts={4}&added={5}&updated={6}&removed={7}&failed={8}&note={9}' -f [uri]::EscapeDataString($k), [uri]::EscapeDataString($env:COMPUTERNAME), [uri]::EscapeDataString($env:USERNAME), [uri]::EscapeDataString($os), $fonts, $a, $u, $r, $f, [uri]::EscapeDataString($note)
    Invoke-RestMethod -Uri ($Hub + '?' + $q) -TimeoutSec 40 | Out-Null
  } catch { Add-Content -Path $LogF -Value ("Hub に知らせられませんでした: " + $_.Exception.Message) -Encoding UTF8 }
}
function Log($m) { Add-Content -Path $LogF -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8; Write-Host $m }

if ($Uninstall) { schtasks /Delete /TN $Task /F | Out-Null; Log 'やめました（入れたフォントは残しています）'; exit 0 }
if ($Install) {
  if (-not $Source) { $Source = Join-Path $env:USERPROFILE 'Box\Hubフォント' }
  Set-Content -Path $CfgF -Value $Source -Encoding UTF8
  if ($Key) { Set-Content -Path $KeyF -Value $Key -Encoding UTF8 }
  Copy-Item -Force $PSCommandPath (Join-Path $Home2 'font-sync.ps1')
  $cmd = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f (Join-Path $Home2 'font-sync.ps1')
  schtasks /Create /TN $Task /TR $cmd /SC DAILY /ST 08:00 /F | Out-Null
  schtasks /Create /TN "$Task-Logon" /TR $cmd /SC ONLOGON /F 2>$null | Out-Null   # 権限がなければ毎日 8 時だけ
  Log "入れました。見る場所: $Source"
}
if (-not $Source) { if (Test-Path $CfgF) { $Source = (Get-Content $CfgF -Encoding UTF8 | Select-Object -First 1) } else { $Source = Join-Path $env:USERPROFILE 'Box\Hubフォント' } }
if (-not (Test-Path $Source)) { Log "フォントの置き場が見えません（Box Drive が動いていない？）: $Source"; Report 0 0 0 0 1 'フォントの置き場が見えません（Box Drive）'; exit 1 }

$src = @(Get-ChildItem -Path $Source -Recurse -File | Where-Object { $Ext -contains $_.Extension.ToLower() })
if ($src.Count -eq 0) { Log '置き場にフォントが 1 つもありません。何もしません（消しません）'; Report 0 0 0 0 0 '置き場が空です'; exit 0 }

Add-Type -Namespace Tk -Name Gdi -MemberDefinition '[DllImport("gdi32.dll", CharSet=CharSet.Unicode)] public static extern int AddFontResource(string f); [DllImport("gdi32.dll", CharSet=CharSet.Unicode)] public static extern bool RemoveFontResource(string f);' -ErrorAction SilentlyContinue
$added = 0; $updated = 0; $failed = 0; $names = @{}
foreach ($f in $src) {
  $names[$f.Name.ToLower()] = 1
  $dst = Join-Path $FontDir $f.Name
  $need = -not (Test-Path $dst)
  if (-not $need) { $d = Get-Item $dst; $need = ($d.Length -ne $f.Length) -or ($d.LastWriteTimeUtc -lt $f.LastWriteTimeUtc) }
  if ($need) {
    $isNew = -not (Test-Path $dst)
    try {
      Copy-Item -Force $f.FullName $dst
      $kind = if ($f.Extension -match 'ot[fc]') { 'OpenType' } else { 'TrueType' }
      New-ItemProperty -Path $RegKey -Name ("{0} ({1})" -f $f.BaseName, $kind) -Value $dst -PropertyType String -Force | Out-Null
      [void][Tk.Gdi]::AddFontResource($dst)
      if ($isNew) { $added++ } else { $updated++ }
    } catch { $failed++; Log ("入れられませんでした（使用中かもしれません。次回また試します）: {0}  {1}" -f $f.Name, $_.Exception.Message) }
  }
}
# 置き場から消されたフォントは、この仕組みが入れたものに限って外す
$removed = 0
if (Test-Path $ListF) {
  foreach ($n in (Get-Content $ListF -Encoding UTF8)) {
    if ($n -and -not $names.ContainsKey($n.ToLower())) {
      $p = Join-Path $FontDir $n
      try { [void][Tk.Gdi]::RemoveFontResource($p)
        Get-ItemProperty -Path $RegKey | ForEach-Object { $_.PSObject.Properties } | Where-Object { $_.Value -eq $p } | ForEach-Object { Remove-ItemProperty -Path $RegKey -Name $_.Name -ErrorAction SilentlyContinue }
        if (Test-Path $p) { Remove-Item -Force $p }; $removed++ } catch { Log "外せませんでした: $n" }
    }
  }
}
Set-Content -Path $ListF -Value ($src | ForEach-Object { $_.Name } | Sort-Object -Unique) -Encoding UTF8
Log ("確認しました: 置き場 {0} 個／新しく入れた {1}／更新 {2}／外した {3}／失敗 {4}" -f $src.Count, $added, $updated, $removed, $failed)
Report $src.Count $added $updated $removed $failed ''
