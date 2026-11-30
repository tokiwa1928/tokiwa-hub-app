# FONTCOLLECT-1: このパソコンに入っているフォント（Windows に最初から入っているものを除く）を、Box の共通の置き場へ写す
#   使い方:  powershell -ExecutionPolicy Bypass -File font-collect.ps1
#   写す先は Box の「Hubフォント」（ここに入れたフォントが各パソコンに入る）。置き場は 1 つだけ（11/30 本多さん）。
#   このパソコンからは何も消さない。同じ名前・同じ大きさのものは写さない。
param([string]$BoxRoot = "")
$ErrorActionPreference = 'Stop'
if (-not $BoxRoot) { $BoxRoot = Join-Path $env:USERPROFILE 'Box' }
if (-not (Test-Path $BoxRoot)) { Write-Host "Box のフォルダが見えません: $BoxRoot （Box Drive を起動してください）"; exit 1 }
$Main = Join-Path $BoxRoot 'Hubフォント'
$Dest = $Main
New-Item -ItemType Directory -Force -Path $Main | Out-Null
$Ext = '.ttf', '.otf', '.ttc', '.otc'
$have = @{}; Get-ChildItem -Path $Main -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $have[$_.Name.ToLower()] = $_.Length }
$list = @()
# 1) このユーザーだけに入っているフォント（全部が後から入れたもの）
$u = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Fonts'
if (Test-Path $u) { $list += Get-ChildItem -Path $u -File | Where-Object { $Ext -contains $_.Extension.ToLower() } }
# 2) パソコン全体に入っているフォントのうち、Windows に最初から入っているもの（持ち主が TrustedInstaller）を除く
$list += Get-ChildItem -Path (Join-Path $env:WINDIR 'Fonts') -File | Where-Object { $Ext -contains $_.Extension.ToLower() } | Where-Object {
  try { (Get-Acl $_.FullName).Owner -notmatch 'TrustedInstaller' } catch { $false } }
$copied = 0; $same = 0; $failed = 0; $rows = @()
foreach ($f in $list) {
  $k = $f.Name.ToLower()
  if ($have.ContainsKey($k) -and $have[$k] -eq $f.Length) { $same++; continue }
  $d = Join-Path $Dest $f.Name
  if ((Test-Path $d) -and ((Get-Item $d).Length -eq $f.Length)) { $same++; continue }
  try { Copy-Item -Force $f.FullName $d; $copied++; $rows += [pscustomobject]@{ ファイル = $f.Name; 大きさKB = [math]::Round($f.Length / 1KB); 元の場所 = $f.DirectoryName } }
  catch { $failed++; Write-Host ("写せませんでした: " + $f.Name) }
}
Write-Host ("このパソコンの後から入れたフォント {0} 個／写した {1}／置き場にもうある {2}／失敗 {3}" -f $list.Count, $copied, $same, $failed)
Write-Host ("写した先: " + $Dest)
