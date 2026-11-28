Set fso = CreateObject("Scripting.FileSystemObject")
Set s = CreateObject("WScript.Shell")
s.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
s.Run "pythonw radar.py", 0, False
