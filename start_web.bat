@echo off
rem Starts bots in one Windows Terminal window ("bots") with a tab per part, like Quant's launchers:
rem   LLM                 start_llm.bat: llama-server on http://127.0.0.1:8080
rem   Web                 the dev server on http://localhost:7477 (pinned to IPv4: cloudflared reads
rem                       "localhost" as IPv6 ::1)
rem   Cloudflare Tunnel   the named tunnel "ariyanto" (%USERPROFILE%\.cloudflared\config.yml), serving
rem                       https://bots.ariyanto.cloud. Shared with quant.ariyanto.cloud: if it is already
rem                       running (e.g. in Quant's "web" window) it is not started again.
rem Close the window to stop bots.
setlocal
set "ROOT=%~dp0."
set "CLOUDFLARED=C:\Program Files (x86)\cloudflared\cloudflared.exe"

wt -w bots new-tab --suppressApplicationTitle --title "LLM" -d "%ROOT%" cmd /k start_llm.bat
wt -w bots new-tab --suppressApplicationTitle --title "Web" -d "%ROOT%" cmd /k bun run dev --host 127.0.0.1

tasklist /fi "imagename eq cloudflared.exe" | find /i "cloudflared.exe" >nul
if errorlevel 1 wt -w bots new-tab --suppressApplicationTitle --title "Cloudflare Tunnel" cmd /k call "%CLOUDFLARED%" tunnel run ariyanto
endlocal
