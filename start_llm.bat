@echo off
rem Starts the local LLM (llama.cpp llama-server, router mode) that bots talks to on http://127.0.0.1:8080.
rem It serves two models, at most one in VRAM at a time (--models-max 1), swapped on demand by the
rem "model" field of each request:
rem   qwen      unsloth/Qwen3.5-9B-GGUF Qwen3.5-9B-Q4_K_M.gguf: the assistant, November Rain, memory cleanup
rem   goetia    mradermacher/Goetia-26B-A4B-v1.3-Absolute-Heretic-ARA-i1-GGUF i1-IQ3_M: the Roleplay conversation.
rem             A Gemma 4 MoE roleplay merge (26B, ~4B active) with refusals removed. The expert weights of
rem             the first N layers stay in system RAM (n-cpu-moe) so the rest fits the 8 GB GPU.
rem             Thinking is capped at 1024 tokens.
rem Each model unloads after 5 idle minutes to free VRAM (and RAM) for games; the next request reloads it.
rem Models live in %LOCALAPPDATA%\llama.cpp\models. The presets are written to %TEMP%\bots-llm.ini.
setlocal
set "MODELS=%LOCALAPPDATA%\llama.cpp\models"
set "PRESETS=%TEMP%\bots-llm.ini"

(
  echo [qwen]
  echo model = %MODELS%\Qwen3.5-9B-Q4_K_M.gguf
  echo ctx-size = 65536
  echo cache-type-k = q8_0
  echo cache-type-v = q8_0
  echo flash-attn = on
  echo n-gpu-layers = 99
  echo load-mode = none
  echo jinja = true
  echo sleep-idle-seconds = 300
  echo.
  echo [goetia]
  echo model = %MODELS%\Goetia-26B-A4B-v1.3-Absolute-Heretic-ARA.i1-IQ3_M.gguf
  echo ctx-size = 16384
  echo cache-type-k = q8_0
  echo cache-type-v = q8_0
  echo flash-attn = on
  echo n-gpu-layers = 99
  echo n-cpu-moe = 16
  echo jinja = true
  echo reasoning-budget = 1024
  echo sleep-idle-seconds = 300
) > "%PRESETS%"

"%LOCALAPPDATA%\Programs\llama.cpp\llama-server.exe" ^
  --models-preset "%PRESETS%" --models-max 1 ^
  --host 127.0.0.1 --port 8080
endlocal
