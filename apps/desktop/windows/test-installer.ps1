# Disposable Windows VM only. Exercise the real per-user installation and its Explorer command.
$ErrorActionPreference = 'Stop'
$release = Join-Path $PSScriptRoot '..\release\windows'
$setup = Get-ChildItem $release -Filter '*-setup.exe'
if (@($setup).Count -ne 1) { throw 'Expected exactly one installer' }
$dir = Join-Path $env:RUNNER_TEMP 'Cold Open Test'
$exe = Join-Path $dir 'Cold Open.exe'
if (Test-Path $dir) { throw 'Test directory already exists' }
Write-Host "Installing $($setup.Name)"
$installer = Start-Process $setup.FullName -ArgumentList "/S /D=$dir" -PassThru
if (!$installer.WaitForExit(90000)) { throw 'Installer timed out' }
if ($installer.ExitCode -ne 0 -or !(Test-Path $exe)) { throw "Install failed: $($installer.ExitCode)" }
$command = (Get-Item 'HKCU:\Software\Classes\ColdOpen.Document\shell\open\command').GetValue('')
if ($command -ne ('"' + $exe + '" -- "%1"')) { throw "Unexpected Explorer command $command" }
$protocol = (Get-Item 'HKCU:\Software\Classes\screenplay\shell\open\command').GetValue('')
if ($protocol -ne $command) { throw 'Expected a registered invite handler' }
$fixture = (Resolve-Path "$PSScriptRoot\..\scripts\fixtures\basic\edge.fountain").Path
$process = Start-Process $exe -ArgumentList ('-- "' + $fixture + '"') -PassThru
try {
  $deadline = (Get-Date).AddSeconds(40)
  do {
    Start-Sleep -Milliseconds 250
    $process.Refresh()
    if ($process.HasExited) { throw "App exited before opening the document: $($process.ExitCode)" }
  } until ($process.MainWindowTitle -like '*edge.fountain*' -or (Get-Date) -gt $deadline)
  if ($process.MainWindowTitle -notlike '*edge.fountain*') { throw "Document did not open: $($process.MainWindowTitle)" }
  Write-Host "PASS installed window: $($process.MainWindowTitle)"
  if (!$process.CloseMainWindow() -or !$process.WaitForExit(15000) -or $process.ExitCode -ne 0) { throw 'App did not close cleanly' }
} finally {
  if (!$process.HasExited) { $process.Kill() }
}
node "$PSScriptRoot\..\scripts\test-packaged-basic.mjs" $dir
if ($LASTEXITCODE -ne 0) { throw 'Packaged tests failed' }
$uninstaller = Get-ChildItem $dir -Filter 'Uninstall*.exe'
$removed = Start-Process $uninstaller.FullName -ArgumentList '/S' -PassThru -Wait
if ($removed.ExitCode -ne 0 -or (Test-Path $exe) -or (Test-Path 'HKCU:\Software\Classes\ColdOpen.Document')) { throw 'Uninstall failed' }
Write-Host 'PASS uninstall'
Get-FileHash $setup.FullName -Algorithm SHA256 | Format-List
