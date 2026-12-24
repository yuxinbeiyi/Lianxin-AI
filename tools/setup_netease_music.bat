@echo off
setlocal
chcp 65001 >nul
where node >nul 2>&1
if errorlevel 1 (
  echo 请安装 Node.js 24 或更新版本。
  exit /b 1
)
node -e "if(Number(process.versions.node.split('.')[0])<24) process.exit(1)"
if errorlevel 1 (
  echo Node.js 版本过低，请安装 24 或更新版本。
  exit /b 1
)
pushd "%~dp0..\vendor\netease-music-mcp"
if errorlevel 1 exit /b 1
call npm install
if errorlevel 1 (
  popd
  echo 服务依赖安装失败，请检查网络。
  exit /b 1
)
popd
call npm install -g neteasecli
if errorlevel 1 (
  echo neteasecli 安装失败，请检查网络和权限。
  exit /b 1
)
mpv --version >nul 2>&1
if errorlevel 1 (
  echo 未找到 mpv，请安装并加入 PATH。
) else (
  echo mpv 已就绪。
)
echo 请先在浏览器登录网易云音乐，再运行 neteasecli auth login 导入 Cookie。
echo 如修改 PATH，请重新打开终端和莲心。
endlocal
