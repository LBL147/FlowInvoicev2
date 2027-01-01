# Dot-source in a dedicated PowerShell before starting any S14 process.
$ErrorActionPreference = 'Stop'
$guard = Join-Path $PSScriptRoot ("../.flowinvoice/s14-guard-" + [guid]::NewGuid().ToString("N"))
$guard = (New-Item -ItemType Directory -Path $guard).FullName
foreach ($item in Get-ChildItem Env:) {
    if ($item.Name -match '^(FLOWINVOICE_|DEEPSEEK_|OPENAI_|LANGCHAIN_|LANGSMITH_|AWS_|AZURE_|HF_|.*PROXY$)|KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL') {
        [Environment]::SetEnvironmentVariable($item.Name, $null, 'Process')
    }
}
$env:FLOWINVOICE_DATA_DIR = $guard
$env:FLOWINVOICE_LOG_DIR = Join-Path $guard 'logs'
$env:FLOWINVOICE_REDIS_DSN = 'memory://'
$env:FLOWINVOICE_ASYNC = '0'
$env:FLOWINVOICE_RAG_ENABLED = '1'
$env:PYTHONPATH = Join-Path $PSScriptRoot 'offline'
$env:PYTHON_DOTENV_DISABLED = '1'
$env:PYTHONDONTWRITEBYTECODE = '1'
$env:PYTHONUTF8 = '1'
$env:HF_HUB_OFFLINE = '1'
$env:FLOWINVOICE_OCR_OFFLINE = '1'
$env:PIP_NO_INDEX = '1'
$env:PIP_DISABLE_PIP_VERSION_CHECK = '1'
$env:npm_config_offline = 'true'
$env:npm_config_audit = 'false'
$env:npm_config_update_notifier = 'false'
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
$env:GIT_CONFIG_COUNT = '0'
