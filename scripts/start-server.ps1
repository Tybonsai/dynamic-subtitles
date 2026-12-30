# Launch the Dynamic Subtitles local bridge server
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot
try {
    python -m server.server --repo $RepoRoot @args
} finally {
    Pop-Location
}
