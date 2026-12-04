# User-side relay to the cretli-desktopd service: stdin -> pipe, pipe -> stdout, nothing else.
# Cretli starts this instead of cretli-desktop.ps1 when the service is installed; the service then
# runs the helper as SYSTEM in this session. Exit code 3: the service is not reachable or not trusted.
$ErrorActionPreference = 'Stop'
# Read/write data, read attributes, read control, synchronize: exactly what the service grants.
$rights = [IO.Pipes.PipeAccessRights]0x00120083
$pipe = New-Object IO.Pipes.NamedPipeClientStream('.', 'cretli-desktopd', $rights, [IO.Pipes.PipeOptions]::Asynchronous,
    [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
try { $pipe.Connect(1500) } catch { [Console]::Error.WriteLine('desktopd-unavailable: ' + $_.Exception.Message); exit 3 }
# Without FILE_CREATE_PIPE_INSTANCE nobody but SYSTEM or an administrator can own this pipe. A pipe
# owned by anyone else was created by an impostor while the service was down: send it nothing.
try { $owner = $pipe.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { $owner = '' }
if ($owner -ne 'S-1-5-18') { [Console]::Error.WriteLine("desktopd-untrusted: pipe owner $owner"); $pipe.Dispose(); exit 3 }
$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()
$up = $stdin.CopyToAsync($pipe, 65536)
$down = $pipe.CopyToAsync($stdout, 65536)
# Either side closing ends the relay; closing the pipe tells the service to stop the helper.
[Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($up, $down)) | Out-Null
$pipe.Dispose()
