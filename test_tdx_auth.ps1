[CmdletBinding()]
param([switch]$TestPython)

$ErrorActionPreference = "Stop"
$TokenUrl = "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token"

if ($PSVersionTable.PSVersion.Major -le 5) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

function ConvertFrom-SecureInput {
    param([Parameter(Mandatory = $true)][Security.SecureString]$Value)

    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Get-TdxHttpFailure {
    param([Parameter(Mandatory = $true)]$ErrorRecord)

    $response = $ErrorRecord.Exception.Response
    if ($null -eq $response) {
        return [pscustomobject]@{ StatusCode = 0; ErrorCode = $null }
    }

    $statusCode = [int]$response.StatusCode
    $body = $ErrorRecord.ErrorDetails.Message
    if ([string]::IsNullOrWhiteSpace($body)) {
        if ($response -is [System.Net.Http.HttpResponseMessage]) {
            $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        }
        elseif ($response -is [System.Net.WebResponse]) {
            $stream = $response.GetResponseStream()
            if ($null -ne $stream) {
                $reader = [IO.StreamReader]::new($stream)
                try {
                    $body = $reader.ReadToEnd()
                }
                finally {
                    $reader.Dispose()
                }
            }
        }
    }

    $errorCode = $null
    if (-not [string]::IsNullOrWhiteSpace($body)) {
        try {
            $payload = ConvertFrom-Json -InputObject $body -ErrorAction Stop
            if ($payload.error -is [string] -and $payload.error -match "^[A-Za-z0-9_]+$") {
                $errorCode = $payload.error
            }
        }
        catch {
            $errorCode = $null
        }
    }

    return [pscustomobject]@{ StatusCode = $statusCode; ErrorCode = $errorCode }
}

function Save-TdxCredential {
    param(
        [Parameter(Mandatory = $true)][string]$ClientId,
        [Parameter(Mandatory = $true)][string]$ClientSecret
    )

    Add-Type -AssemblyName System.Security -ErrorAction Stop
    $credentialJson = ConvertTo-Json -InputObject ([ordered]@{
        client_id = $ClientId
        client_secret = $ClientSecret
    }) -Compress
    $plainBytes = [Text.Encoding]::UTF8.GetBytes($credentialJson)
    $encryptedBytes = $null
    $temporaryPath = $null

    try {
        $encryptedBytes = [System.Security.Cryptography.ProtectedData]::Protect(
            $plainBytes,
            $null,
            [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $localAppData = [Environment]::GetFolderPath(
            [Environment+SpecialFolder]::LocalApplicationData
        )
        if ([string]::IsNullOrWhiteSpace($localAppData)) {
            throw [InvalidOperationException]::new("Local application data path is unavailable.")
        }

        $credentialDirectory = Join-Path $localAppData "TDX"
        [IO.Directory]::CreateDirectory($credentialDirectory) | Out-Null
        $credentialPath = Join-Path $credentialDirectory "tdx_credentials.dpapi"
        $temporaryPath = Join-Path $credentialDirectory (
            ".tdx-credentials-" + [Guid]::NewGuid().ToString("N") + ".tmp"
        )
        [IO.File]::WriteAllBytes($temporaryPath, $encryptedBytes)

        if ([IO.File]::Exists($credentialPath)) {
            [IO.File]::Replace($temporaryPath, $credentialPath, $null)
        }
        else {
            [IO.File]::Move($temporaryPath, $credentialPath)
        }
    }
    finally {
        [Array]::Clear($plainBytes, 0, $plainBytes.Length)
        if ($null -ne $temporaryPath -and [IO.File]::Exists($temporaryPath)) {
            [IO.File]::Delete($temporaryPath)
        }
        $credentialJson = $null
        $encryptedBytes = $null
    }
}

function Invoke-TdxTokenRequest {
    param(
        [Parameter(Mandatory = $true)][hashtable]$Form,
        [string]$BasicAuthorization
    )

    try {
        if ([string]::IsNullOrWhiteSpace($BasicAuthorization)) {
            $result = Invoke-RestMethod -Uri $TokenUrl -Method Post `
                -ContentType "application/x-www-form-urlencoded" -Body $Form -ErrorAction Stop
        }
        else {
            $headers = @{ Authorization = "Basic $BasicAuthorization" }
            $result = Invoke-RestMethod -Uri $TokenUrl -Method Post `
                -ContentType "application/x-www-form-urlencoded" -Body $Form `
                -Headers $headers -ErrorAction Stop
        }
    }
    catch {
        $failure = Get-TdxHttpFailure -ErrorRecord $_
        if ($failure.StatusCode -eq 0) {
            throw [InvalidOperationException]::new("無法連線 TDX 權杖服務；請檢查網路與 TLS 設定。")
        }
        return [pscustomobject]@{
            Success = $false
            StatusCode = $failure.StatusCode
            ErrorCode = $failure.ErrorCode
            AuthMethod = $authMethod
            Token = $null
        }
    }

    if ($null -eq $result.access_token -or [string]::IsNullOrWhiteSpace([string]$result.access_token)) {
        return [pscustomobject]@{
            Success = $false
            StatusCode = 200
            ErrorCode = "invalid_response"
            AuthMethod = $authMethod
            Token = $null
        }
    }

    return [pscustomobject]@{
        Success = $true
        StatusCode = 200
        ErrorCode = $null
        AuthMethod = $authMethod
        Token = [string]$result.access_token
    }
}

$clientIdSecure = $null
$clientSecretSecure = $null
$clientId = $null
$clientSecret = $null
$attempt = $null

try {
    $clientIdSecure = Read-Host "TDX Client ID（輸入隱藏）" -AsSecureString
    $clientSecretSecure = Read-Host "TDX Client Secret（輸入隱藏）" -AsSecureString
    $clientId = ConvertFrom-SecureInput -Value $clientIdSecure
    $clientSecret = ConvertFrom-SecureInput -Value $clientSecretSecure
    if ([string]::IsNullOrWhiteSpace($clientId) -or [string]::IsNullOrWhiteSpace($clientSecret)) {
        Write-Host "認證測試失敗：Client ID 與 Client Secret 不可空白。" -ForegroundColor Red
        return
    }

    $attempt = Invoke-TdxTokenRequest -Form @{
        grant_type = "client_credentials"
        client_id = $clientId
        client_secret = $clientSecret
    }

    if (-not $attempt.Success -and $attempt.ErrorCode -eq "invalid_client") {
        $encodedPair = [Net.WebUtility]::UrlEncode($clientId) + ":" +
            [Net.WebUtility]::UrlEncode($clientSecret)
        $basicAuthorization = [Convert]::ToBase64String(
            [Text.Encoding]::ASCII.GetBytes($encodedPair)
        )
        $attempt = Invoke-TdxTokenRequest -Form @{
            grant_type = "client_credentials"
        } -BasicAuthorization $basicAuthorization
    }

    if ($attempt.Success) {
        try {
            Save-TdxCredential -ClientId $clientId -ClientSecret $clientSecret
        }
        catch {
            Write-Host "TDX authentication succeeded, but DPAPI credential save failed: $($_.Exception.Message)" -ForegroundColor Red
            return
        }
        Write-Host "TDX credentials saved as a DPAPI-encrypted file for the current Windows user."
        Write-Host "PowerShell authentication method: $($attempt.AuthMethod)"
        if ($TestPython) {
            $previousClientId = $env:TDX_CLIENT_ID
            $previousClientSecret = $env:TDX_CLIENT_SECRET
            $hadClientId = Test-Path Env:TDX_CLIENT_ID
            $hadClientSecret = Test-Path Env:TDX_CLIENT_SECRET
            $env:TDX_CLIENT_ID = $clientId
            $env:TDX_CLIENT_SECRET = $clientSecret
            $pythonOutput = $null
            $pythonExitCode = 1
            $locationPushed = $false
            $pythonCode = @'
import os
import sys

try:
    from fetch_parking import get_access_token
    get_access_token(
        os.environ["TDX_CLIENT_ID"],
        os.environ["TDX_CLIENT_SECRET"],
    )
except Exception as error:
    print("PYTHON_AUTH_FAIL: " + str(error))
    sys.exit(1)

print("PYTHON_AUTH_OK")
'@
            try {
                Push-Location (Split-Path -Parent $PSCommandPath)
                $locationPushed = $true
                $pythonOutput = & python -c $pythonCode 2>&1
                $pythonExitCode = $LASTEXITCODE
            }
            finally {
                if ($locationPushed) {
                    Pop-Location
                }
                if ($hadClientId) {
                    $env:TDX_CLIENT_ID = $previousClientId
                }
                else {
                    Remove-Item Env:TDX_CLIENT_ID -ErrorAction SilentlyContinue
                }
                if ($hadClientSecret) {
                    $env:TDX_CLIENT_SECRET = $previousClientSecret
                }
                else {
                    Remove-Item Env:TDX_CLIENT_SECRET -ErrorAction SilentlyContinue
                }
            }

            if ($pythonExitCode -eq 0 -and ($pythonOutput -join "`n") -match "PYTHON_AUTH_OK") {
                Write-Host "Python authentication succeeded with the same credentials."
            }
            else {
                $pythonMessage = $pythonOutput -join " "
                if ($pythonMessage -match "PYTHON_AUTH_FAIL: (.+)") {
                    Write-Host "Python authentication failed: $($Matches[1])" -ForegroundColor Red
                }
                else {
                    Write-Host "Python comparison did not complete (exit code $pythonExitCode)." -ForegroundColor Red
                }
            }
        }
        Write-Host "TDX 認證成功。權杖已取得但不會顯示或儲存。" -ForegroundColor Green
        return
    }

    $errorSuffix = if ($attempt.ErrorCode) { " ($($attempt.ErrorCode))" } else { "" }
    Write-Host "TDX 認證失敗：HTTP $($attempt.StatusCode)$errorSuffix" -ForegroundColor Red
}
catch {
    Write-Host "認證測試未完成：$($_.Exception.Message)" -ForegroundColor Red
}
finally {
    if ($null -ne $clientIdSecure) {
        $clientIdSecure.Dispose()
    }
    if ($null -ne $clientSecretSecure) {
        $clientSecretSecure.Dispose()
    }
    $clientId = $null
    $clientSecret = $null
    $attempt = $null
}
