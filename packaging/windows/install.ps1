# Praex CLI installer for Windows (Windows PowerShell 5.1 and PowerShell 7)
# Usage, in PowerShell:  irm https://praex.ai/install.ps1 | iex
#
# Installs praex.exe to %LOCALAPPDATA%\Praex\bin and adds that folder to your user PATH.
# No admin rights needed; nothing outside your user profile changes.
#
#   PRAEX_INSTALL_DIR=<folder>   install somewhere else
#   PRAEX_NO_MODIFY_PATH=1       leave PATH alone
#   PRAEX_BASE_URL=<url>         another release channel (default https://praex.ai)
#   PRAEX_INSTALL_ANY_OS=1       run on Linux or macOS with pwsh (for testing this script only)
#
# The whole script is one script block: `iex` runs text in the caller's session, so this keeps its
# variables and settings out of that session, and a failure ends the script, never the window.
& {
  $ErrorActionPreference = 'Stop'
  # Invoke-WebRequest's progress bar makes downloads many times slower in Windows PowerShell 5.1.
  $ProgressPreference = 'SilentlyContinue'

  $platform = 'windows-x64'
  $asset = 'praex-windows-x64.zip'

  function Fail([string]$message, [string[]]$detail = @()) {
    Write-Host ''
    Write-Host "praex: $message" -ForegroundColor Red
    foreach ($line in $detail) { Write-Host "  $line" -ForegroundColor Red }
    throw "praex install failed: $message"
  }

  # Runs `praex.exe --version`. Version is its last output line, or $null when it does not start or
  # fails; Output keeps what it printed. Native output goes through 'Continue': under 'Stop', Windows
  # PowerShell 5.1 turns any line the program writes to stderr into a terminating error.
  function Get-PraexVersion([string]$exe) {
    $ErrorActionPreference = 'Continue'
    try {
      $out = @(& $exe --version 2>&1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
      $ok = ($LASTEXITCODE -eq 0) -and ($out.Count -gt 0)
      $version = $null
      if ($ok) { $version = $out[-1] }
      return [pscustomobject]@{ Version = $version; Output = $out }
    } catch {
      return [pscustomobject]@{ Version = $null; Output = @($_.Exception.Message) }
    }
  }

  # Adds $dir to the user PATH in the registry (HKCU\Environment), keeping the value's %VARIABLES%
  # as they are; reading it through .NET would expand them and save the expanded text. Returns
  # $false when the folder is already on the user PATH.
  function Add-UserPath([string]$dir) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try {
      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $want = $dir.TrimEnd('\')
      foreach ($entry in ($raw -split ';')) {
        if (-not $entry.Trim()) { continue }
        if ([Environment]::ExpandEnvironmentVariables($entry.Trim()).TrimEnd('\') -ieq $want) { return $false }
      }
      $kept = $raw.Trim().TrimEnd(';')
      if ($kept) { $new = "$kept;$dir" } else { $new = $dir }
      $key.SetValue('Path', $new, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    } finally {
      $key.Close()
    }
    # Tell Explorer and new terminals that the environment changed. .NET broadcasts that message
    # whenever it sets a user variable, so set and remove a throwaway one.
    [Environment]::SetEnvironmentVariable('PRAEX_INSTALL_REFRESH', '1', 'User')
    [Environment]::SetEnvironmentVariable('PRAEX_INSTALL_REFRESH', [NullString]::Value, 'User')
    return $true
  }

  # Moves a file, retried up to 10 times, 100 ms apart, while something holds it: on Windows an
  # antivirus scanner often opens a new exe for a moment. A missing file fails at once.
  function Move-WithRetry([string]$from, [string]$to, [scriptblock]$move = { param($a, $b) [IO.File]::Move($a, $b) }, [int]$delayMs = 100) {
    for ($attempt = 1; ; $attempt++) {
      try {
        & $move $from $to | Out-Null
        return
      } catch {
        $e = $_.Exception
        while ($e.InnerException -and -not ($e -is [IO.IOException] -or $e -is [UnauthorizedAccessException])) { $e = $e.InnerException }
        $missing = ($e -is [IO.FileNotFoundException]) -or ($e -is [IO.DirectoryNotFoundException])
        $busy = (($e -is [IO.IOException]) -or ($e -is [UnauthorizedAccessException])) -and -not $missing
        if (-not $busy -or $attempt -ge 10) { throw }
        Start-Sleep -Milliseconds $delayMs
      }
    }
  }

  # Puts $staged in place of $exe. A running praex.exe cannot be overwritten, but it can be renamed,
  # so the current one moves aside to praex.exe.<8 hex>.old first. If the new one cannot be moved in,
  # the old one goes back; if that fails too, the error says where it is. Returns the .old path or $null.
  function Install-PraexExe([string]$staged, [string]$exe, [scriptblock]$move = { param($a, $b) [IO.File]::Move($a, $b) }, [int]$delayMs = 100) {
    $old = $null
    if (Test-Path -LiteralPath $exe) {
      $old = "$exe." + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.old'
      try {
        Move-WithRetry $exe $old $move $delayMs
      } catch {
        throw "could not move the current praex.exe aside: $($_.Exception.Message)"
      }
    }
    try {
      Move-WithRetry $staged $exe $move $delayMs
    } catch {
      $reason = $_.Exception.Message
      if ($old) {
        $back = $true
        try { Move-WithRetry $old $exe $move $delayMs } catch { $back = $false }
        if (-not $back) {
          throw "the new praex.exe could not be moved in ($reason), and the previous one could not be moved back. It is at ${old}: rename it to praex.exe."
        }
      }
      throw "could not put praex.exe in $(Split-Path -Parent $exe): $reason"
    }
    return $old
  }

  # ---- where we are ----
  if ($PSVersionTable.PSVersion.Major -lt 5) {
    Fail "this installer needs PowerShell 5.1 or newer (found $($PSVersionTable.PSVersion))."
  }
  $onWindows = ($PSVersionTable.PSEdition -ne 'Core') -or $IsWindows
  if (-not $onWindows -and $env:PRAEX_INSTALL_ANY_OS -ne '1') {
    Fail 'this installer is for Windows.' @('On Linux and macOS run:  curl -fsSL https://praex.ai/install.sh | bash')
  }
  if ($onWindows) {
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    if ($arch -eq 'ARM64') {
      Write-Host 'Windows on Arm: installing the x64 build, which Windows 11 runs under emulation.'
    } elseif ($arch -ne 'AMD64') {
      Fail "praex ships for 64 bit Windows (x64). This machine reports '$arch'."
    }
  }

  $base = $env:PRAEX_BASE_URL
  if (-not $base) { $base = 'https://praex.ai' }
  $base = $base.TrimEnd('/')

  $dir = $env:PRAEX_INSTALL_DIR
  if (-not $dir) {
    if (-not $env:LOCALAPPDATA) { Fail 'LOCALAPPDATA is not set, so there is no user folder to install to. Set PRAEX_INSTALL_DIR.' }
    $dir = Join-Path $env:LOCALAPPDATA 'Praex\bin'
  }
  $dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dir)

  # TLS 1.2 for older Windows 10 builds where Windows PowerShell does not offer it by default.
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch { }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('praex-install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  try {
    # ---- what to install: latest.json names the version and the zip's checksum ----
    try {
      $manifest = Invoke-RestMethod -UseBasicParsing -Uri "$base/dl/latest.json" -Headers @{ 'Cache-Control' = 'no-cache' }
    } catch {
      Fail "could not read $base/dl/latest.json" @($_.Exception.Message, 'Check your connection and try again.')
    }
    # A proxy, a firewall or a Wi-Fi sign-in page answers with a web page instead of the manifest.
    if ($manifest -isnot [pscustomobject] -or -not $manifest.PSObject.Properties['version']) {
      # irm turns a page that is well-formed XML into an XmlDocument; show its text either way
      if ($manifest -is [xml]) { $seen = $manifest.OuterXml } else { $seen = "$manifest" }
      $seen = ($seen -replace '\s+', ' ').Trim()
      if ($seen.Length -gt 100) { $seen = $seen.Substring(0, 100) + '...' }
      Fail "$base/dl/latest.json did not answer with the praex release manifest." @(
        'A proxy, a firewall or a Wi-Fi sign-in page may be in the way. Open https://praex.ai in a browser, then run the installer again.',
        "It answered: $seen"
      )
    }
    $entry = $null
    if ($manifest -and $manifest.platforms) { $entry = $manifest.platforms.$platform }
    $want = $null
    if ($entry) { $want = ([string]$entry.sha256).Trim() }
    if (-not $entry -or $want -notmatch '^[0-9a-fA-F]{64}$') {
      Fail "the current release has no Windows build yet (no $platform entry in latest.json)." @('See https://praex.ai/download for other ways to run praex.')
    }
    if ($entry.asset -and [string]$entry.asset -ne $asset) {
      Fail "latest.json names '$($entry.asset)' for $platform, expected $asset. Nothing was installed."
    }
    $version = [string]$manifest.version

    Write-Host "Downloading praex $version ($asset)..."
    $zip = Join-Path $tmp $asset
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/dl/$asset" -OutFile $zip
    } catch {
      Fail "could not download $base/dl/$asset" @($_.Exception.Message)
    }

    Write-Host 'Verifying checksum...'
    # .NET, not Get-FileHash: Windows PowerShell 5.1 started from a PowerShell 7 window inherits 7's module
    # path, and Get-FileHash is then missing (seen on a Windows Server 2025 runner).
    $stream = [IO.File]::OpenRead($zip)
    try {
      $sha = [Security.Cryptography.SHA256]::Create()
      $got = -join ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') })
    } finally {
      $stream.Dispose()
    }
    if ($got -ne $want.ToLowerInvariant()) {
      Fail "checksum mismatch for $asset. Nothing was installed." @(
        "expected: $($want.ToLowerInvariant())",
        "actual:   $got",
        'A release may have gone out while this ran: run the installer again. If it fails again, report it at https://praex.ai.'
      )
    }

    # ---- unpack and test the new build before it replaces anything ----
    $unpacked = Join-Path $tmp 'new'
    try {
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($zip, $unpacked)
    } catch {
      Fail "could not unpack $asset" @($_.Exception.Message)
    }
    $new = Join-Path $unpacked 'praex.exe'
    if (-not (Test-Path -LiteralPath $new -PathType Leaf)) { Fail "$asset has no praex.exe in it. Nothing was installed." }
    $probe = Get-PraexVersion $new
    if (-not $probe.Version) {
      Fail 'the downloaded build does not run on this machine. Nothing was installed.' (@($probe.Output | Select-Object -Last 3) + @(
        'praex needs a 64 bit CPU with AVX2 (Intel Haswell or AMD Excavator, 2013 or later).',
        'If that is not it, please report it at https://praex.ai with the lines above.'
      ))
    }

    # ---- install: a running praex.exe cannot be overwritten, but it can be renamed ----
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $exe = Join-Path $dir 'praex.exe'
    $staged = Join-Path $dir ('.praex-install-' + [Guid]::NewGuid().ToString('N'))
    Copy-Item -LiteralPath $new -Destination $staged
    $old = $null
    try {
      $old = Install-PraexExe $staged $exe
    } catch {
      Fail $_.Exception.Message
    } finally {
      Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
    }

    $check = Get-PraexVersion $exe
    $installed = $check.Version
    if (-not $installed) {
      $detail = @($check.Output | Select-Object -Last 3)
      if ($old) { $detail += "The previous praex.exe is still there as $old." }
      Fail "installed to $exe but it does not start." $detail
    }
    # Only now that the new one runs: remove copies an update or a reinstall moved aside. Only the
    # names those generate, so a praex.exe.old backup of your own stays. One still running stays too.
    Get-ChildItem -LiteralPath $dir -Filter 'praex.exe.*.old' -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^praex\.exe\.(\d+-)?[0-9a-f]{8}\.old$' } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }

  # ---- PATH (user only, never the machine PATH) ----
  Write-Host ''
  Write-Host "  Installed: $exe ($installed)"
  $sep = [IO.Path]::PathSeparator
  $inSession = @($env:Path -split [regex]::Escape([string]$sep) | Where-Object { $_.TrimEnd('\') -ieq $dir.TrimEnd('\') }).Count -gt 0
  if ($env:PRAEX_NO_MODIFY_PATH -eq '1') {
    if (-not $inSession) { Write-Host "  NOTE: add $dir to your PATH to run praex by name." }
  } elseif ($onWindows) {
    $added = $false
    try {
      $added = Add-UserPath $dir
    } catch {
      Write-Host "  Could not add $dir to your user PATH: $($_.Exception.Message)" -ForegroundColor Yellow
      Write-Host "  Add it by hand: Settings, System, About, Advanced system settings, Environment Variables." -ForegroundColor Yellow
    }
    if ($added) { Write-Host "  Added $dir to your user PATH." }
    # This window too, so praex works here without opening a new terminal.
    if (-not $inSession) { $env:Path = "$env:Path$sep$dir"; $inSession = $true }
  }
  Write-Host ''
  if ($inSession) { Write-Host '  Start it:           praex' } else { Write-Host "  Start it:           $exe" }
  Write-Host '  Free hosted model:  praex login   (Velox III: free, every day)'
  Write-Host '  Or bring your own keys. praex speaks every major provider.'
  Write-Host '  Other terminals that were already open need a restart to find praex.'
}
