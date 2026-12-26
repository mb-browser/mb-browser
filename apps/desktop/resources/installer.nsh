; 安装期平台拦截（docs/product.md「支持平台」）：
; 安装包只产 win-x64；ARM64 Windows 与 32 位 Windows 检测到后提示并中止安装。
; electron-builder 默认 include buildResources 下的 installer.nsh（即本文件）。
!include "LogicLib.nsh"
!include "x64.nsh"

!macro customInit
  ${If} ${IsNativeARM64}
    MessageBox MB_ICONSTOP|MB_OK "MB Browser 仅支持 Windows x86_64 / MB Browser only supports Windows x86_64.$\nWindows ARM64 is not supported."
    Abort
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "MB Browser 仅支持 Windows x86_64 / MB Browser only supports Windows x86_64.$\n32-bit Windows is not supported."
    Abort
  ${EndIf}
!macroend
