; ════════════════════════════════════════════════════════════════════════════════
; hotkey-creater.ahk — Global Alt+Space Quick Launcher for Creater AI (AHK v2)
; Press Alt+Space anywhere in Windows (VS Code, Chrome, Games) to send a quick
; command to your local Creater AI JARVIS Web server or open the dashboard.
; ════════════════════════════════════════════════════════════════════════════════
#Requires AutoHotkey v2.0
#SingleInstance Force

!Space:: {
    ib := InputBox("Bol bro, kya karna hai? (Leave empty to open Creater AI)", "🤖 Creater AI — Quick Command", "w440 h125")
    if (ib.Result = "Cancel")
        return

    cmd := Trim(ib.Value)
    if (cmd = "") {
        Run("http://localhost:3000/")
        return
    }

    ; Send quick command to local Creater AI /api/chat endpoint in background
    escaped := StrReplace(cmd, '"', '\"')
    psCmd := 'powershell -NoProfile -WindowStyle Hidden -Command "Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/chat -ContentType application/json -Body ''{\"message\":\"' escaped '\"}'' | Out-Null"'
    Run(psCmd, , "Hide")
    TrayTip("Command sent to Creater AI: " cmd, "🤖 Creater AI", 1)
}

; Global Double-Esc Hardware Kill Switch — aborts active CUA loops without blocking normal Esc
~Esc:: {
    static lastEscTime := 0
    now := A_TickCount
    if (lastEscTime > 0 && (now - lastEscTime) <= 400) {
        lastEscTime := 0
        psAbort := 'powershell -NoProfile -WindowStyle Hidden -Command "Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/cua/abort -ContentType application/json -Body ''{\"reason\":\"double-esc\"}'' | Out-Null"'
        Run(psAbort, , "Hide")
        TrayTip("CUA Emergency Stop triggered (Double-Esc)", "🛑 Creater AI", 2)
    } else {
        lastEscTime := now
    }
}
