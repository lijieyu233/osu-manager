Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
localApp = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
venvPyw = localApp & "\osu-manager\venv-ui\Scripts\pythonw.exe"
If fso.FileExists(venvPyw) Then
  shell.Run """" & venvPyw & """ desktop.py", 1, False
Else
  shell.Run "uv run --no-project --python 3.12 --with pywebview python desktop.py", 0, False
End If
