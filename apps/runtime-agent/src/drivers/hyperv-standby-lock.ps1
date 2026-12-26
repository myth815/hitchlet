$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadLine() | ConvertFrom-Json
$handle = $null
do {
    try {
        $handle = [IO.File]::Open($request.path, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch {
        $code = $_.Exception.GetBaseException().HResult -band 65535
        if ($code -notin 32,33 -or !$request.wait -or
            [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $request.deadlineMs) { throw }
        Start-Sleep -Milliseconds 50
    }
} until ($handle)
try {
    [Console]::WriteLine('held')
    [void][Console]::In.ReadToEnd()
} finally {
    $handle.Dispose()
}
