// scripts/hidden-launch.js: run a command with NO console window (Windows Script Host, JScript).
//
// A Scheduled Task starts its action with the user's token, so a console program (bun.exe) opens a console window at
// every start. wscript.exe has no console of its own: it starts the real process hidden. It WAITS for the child, so the
// task stays "Running" for the worker's whole life (the 5-minute trigger is then a no-op, IgnoreNew), and it passes the
// child's exit code on, so a crash shows as the task's LastTaskResult. (Seen 27 Dec 2026: RestartOnFailure does not act on
// a non-zero exit code; the 5-minute trigger brings the worker back.)
// Measured 26 Dec 2026: conhost --headless loses the exit code; powershell -WindowStyle Hidden shows a window for ~0.5 s.
//
// The same as hidden-launch.vbs, which Windows without VBScript cannot run. Install copies this file to
// %LOCALAPPDATA%\captain-memo\bin and the task runs that copy (src/services/service-manager/windows-launcher.ts).
//
// Usage:  wscript.exe //nologo //B //E:JScript hidden-launch.js <exe> [args...]
// JScript is ECMAScript 3 (var only), and this file stays ASCII.
var sh = new ActiveXObject("WScript.Shell");
var args = WScript.Arguments;
var cmd = "";
for (var i = 0; i < args.length; i++) {
  var a = args.Item(i);
  if (a.indexOf(" ") >= 0) a = '"' + a + '"';   // quote tokens with spaces
  if (i > 0) cmd += " ";
  cmd += a;
}
// 0 = hidden window; true = wait for the process to exit.
WScript.Quit(sh.Run(cmd, 0, true));
