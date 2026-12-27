param([string]$Program, [object[]]$Arguments)

# The Windows VMBus endpoint supplies the existing allocation's authenticated
# account. Run the product program in PowerShell 7 under that same account.
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$entry = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    $xml = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
    $request = [System.Management.Automation.PSSerializer]::Deserialize($xml)
    $parameters = @($request.Arguments)
    $result = @(& ([ScriptBlock]::Create($request.Program)) @parameters)
    if ($result.Count -ne 1 -or $result[0] -isnot [string]) { exit 1 }
    [Console]::Out.WriteLine($result[0])
} catch { exit 1 }
'@
$child = [Diagnostics.Process]::new()
$child.StartInfo.FileName = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
$child.StartInfo.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' +
    [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry))
$child.StartInfo.UseShellExecute = $false
$child.StartInfo.CreateNoWindow = $true
$child.StartInfo.RedirectStandardInput = $true
$child.StartInfo.RedirectStandardOutput = $true
$child.StartInfo.RedirectStandardError = $true
$child.StartInfo.StandardOutputEncoding = $utf8
$child.StartInfo.StandardErrorEncoding = $utf8
$started = $false
try {
    # The same guest account serializes and consumes SecureString parameters
    # with DPAPI. The payload travels only through a pipe in that guest.
    $request = @{ Program = $Program; Arguments = $Arguments }
    $xml = [System.Management.Automation.PSSerializer]::Serialize($request, 16)
    $payload = [Convert]::ToBase64String($utf8.GetBytes($xml))
    $started = $child.Start()
    if (!$started) { throw 'guest_pwsh_start_failed' }
    $output = $child.StandardOutput.ReadToEndAsync()
    $errors = $child.StandardError.ReadToEndAsync()
    $child.StandardInput.WriteLine($payload)
    $child.StandardInput.Close()
    $child.WaitForExit()
    $null = $errors.GetAwaiter().GetResult()
    if ($child.ExitCode -ne 0) { throw 'guest_pwsh_execution_failed' }
    $output.GetAwaiter().GetResult().TrimEnd([char]13,[char]10)
} finally {
    if ($started -and !$child.HasExited) { $child.Kill() }
    $child.Dispose()
}
