$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_ACTIONS -ne 'true') { throw 'Cloud only' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$u = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]::Descendants
$all = [Windows.Automation.Condition]::TrueCondition
$dir = Join-Path $env:RUNNER_TEMP 'test-home'
[IO.File]::WriteAllText("$pwd\bin\portable-data.json",(@{appHome=$dir}|ConvertTo-Json))
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--force-renderer-accessibility --disable-gpu'
$env:WEBVIEW2_USER_DATA_FOLDER="$dir-webview"
foreach ($step in 0,1,2) {
  $app = Start-Process "$pwd\bin\ccgui-next.exe" -WindowStyle Hidden -PassThru
  try {
    Start-Sleep -Seconds 7
    for ($attempt=0; $attempt -lt 15; $attempt++) {
    Start-Sleep -Seconds 2
    $app.Refresh()
    if (!$app.MainWindowHandle.ToInt64()) {continue}
    $win = $u::FromHandle($app.MainWindowHandle)
    $buttons = $win.FindAll($scope,$all)
    $buttons | Where-Object {$_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button'} | Select-Object -First 25 | ForEach-Object { Write-Host $_.Current.Name }
    $settings = $buttons | Where-Object {$_.Current.Name -match '^(Settings|Open settings|\u8bbe\u7f6e)$' -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button'} | Select-Object -First 1
    if ($settings) {break}
    }
    $settings.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    for ($attempt=0; $attempt -lt 6; $attempt++) {
    Start-Sleep -Seconds 3
    $items = $win.FindAll($scope,$all)
    $items | Where-Object {$_.Current.Name -match 'thinking|General|\u601d\u8003'} | ForEach-Object { Write-Host $_.Current.Name $_.Current.ControlType.ProgrammaticName }
    $item = $items | Where-Object {$_.Current.Name -match '^(Collapse thinking by default|\u601d\u8003\u5185\u5bb9\u9ed8\u8ba4\u6298\u53e0)$' -and $_.Current.ControlType.ProgrammaticName -ne 'ControlType.Text'} | Select-Object -First 1
    if ($item) {break}
    }
    $toggle = $item.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    $state = [int]$toggle.Current.ToggleState
    Write-Host "Launch $step switch=$state"
    if ($state -ne ($step % 2)) { throw 'Wrong UI state' }
    if ($step -lt 2) {
      $toggle.Toggle()
      Start-Sleep -Seconds 2
      $value = (Get-Content "$dir\settings.json" -Raw -Encoding UTF8 | ConvertFrom-Json).thinkingDefaultCollapsed
      Write-Host "Saved value=$value"
      if ($value -ne ($step -eq 0)) { throw 'Wrong saved state' }
    }
  } finally {
    Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
}
