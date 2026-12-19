<#
.SYNOPSIS
  One-click Windows launcher for Creater AI Assistant (16 GB RAM CPU-optimized).
.DESCRIPTION
  Sets OLLAMA_NUM_PARALLEL=2 and OLLAMA_MAX_LOADED_MODELS=2 for fast parallel
  sub-agents, prints live RAM headroom, and launches Creater AI in dev, tui, web, or all mode.
.EXAMPLE
  .\start-creater.ps1
  .\start-creater.ps1 -Mode tui
  .\start-creater.ps1 -Mode web
  .\start-creater.ps1 -Mode all
#>
param(
  [ValidateSet("dev", "tui", "web", "all")]
  [string]$Mode = "tui"
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

# Single-model local Ollama settings tuned for 16 GB RAM CPU-only + qwen3:4b (no RAM overload / model swapping)
$env:OLLAMA_FAST_MODEL = "qwen3:4b"
$env:OLLAMA_PRIMARY_MODEL = "qwen3:4b"
$env:OLLAMA_CODER_MODEL = "qwen3:4b"
$env:OLLAMA_ROUTER_MODEL = "qwen3:4b"
$env:OLLAMA_NUM_PARALLEL = "1"
$env:OLLAMA_MAX_LOADED_MODELS = "1"
$env:OLLAMA_KEEP_ALIVE = "15m"
$env:MIN_FREE_RAM_MB = "2048"

$os = Get-CimInstance Win32_OperatingSystem
$freeMb = [math]::Round($os.FreePhysicalMemory / 1024)
$totalMb = [math]::Round($os.TotalVisibleMemorySize / 1024)

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  Creater AI Assistant - 16GB CPU Launcher (qwen3:4b)" -ForegroundColor Cyan
Write-Host "  Mode: $Mode | Free RAM: $freeMb MB / $totalMb MB" -ForegroundColor Green
Write-Host "  Model: qwen3:4b | PARALLEL=1 | MAX_LOADED=1 | KEEP_ALIVE=15m" -ForegroundColor DarkGray
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

switch ($Mode) {
  "dev" {
    bun run dev
  }
  "tui" {
    bun run tui
  }
  "web" {
    Write-Host "Launching Creater AI Web UI -> http://localhost:3000/" -ForegroundColor Yellow
    bun run web:dev
  }
  "all" {
    Write-Host "Starting Creater AI Web UI (http://localhost:3000/) in background window..." -ForegroundColor Yellow
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$PSScriptRoot'; bun run web:dev"
    Write-Host "Starting Creater AI TUI..." -ForegroundColor Green
    bun run tui
  }
}
