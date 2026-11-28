@echo off
rem Build the native deck search InFalsusDeck.exe (needs CUDA Toolkit 12.x and Visual Studio 2022 Build Tools).
rem Kept ASCII with CRLF line endings: cmd.exe misreads UTF-8 batch files.
rem The CUDA runtime is linked statically: machines without an NVIDIA GPU or driver still run it (CPU threads instead).
rem -fmad=false: no fused multiply-add, so GPU numbers match JS bit for bit (test/deck_native.test.js compares them).
rem sm_89 = RTX 40 series; the embedded PTX (compute_75) lets older or newer GPUs JIT-compile.
setlocal
set "VCVARS=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
if not exist "%VCVARS%" set "VCVARS=C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat"
call "%VCVARS%" >nul || exit /b 1
cd /d "%~dp0"
nvcc -O3 -fmad=false -cudart static -gencode arch=compute_89,code=sm_89 -gencode arch=compute_75,code=compute_75 -allow-unsupported-compiler -Xcompiler "/O2 /utf-8 /EHsc" -o InFalsusDeck.exe deck_search.cu || exit /b 1
echo Built deck_native\InFalsusDeck.exe
