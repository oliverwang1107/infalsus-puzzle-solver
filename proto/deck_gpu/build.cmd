@echo off
rem 編譯 GPU 原型（要 CUDA Toolkit 12.x 與 Visual Studio 2022 Build Tools）。輸出 proto\deck_gpu\deck_sim.exe
setlocal
set VCVARS=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat
if not exist "%VCVARS%" set VCVARS=C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat
call "%VCVARS%" >nul || exit /b 1
cd /d "%~dp0"
nvcc -O3 -arch=sm_89 -allow-unsupported-compiler -Xcompiler "/O2 /utf-8 /EHsc" -o deck_sim.exe deck_sim.cu || exit /b 1
echo 已產生 deck_sim.exe
