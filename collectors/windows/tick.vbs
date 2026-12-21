Option Explicit
Dim files, shell, folder, node, worker, result
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = files.GetParentFolderName(WScript.ScriptFullName)
node = WScript.Arguments.Item(0)
worker = files.BuildPath(folder, "station.mjs")
shell.CurrentDirectory = folder
result = shell.Run(Chr(34) & node & Chr(34) & " " & Chr(34) & worker & Chr(34) & " tick", 0, True)
WScript.Quit result
